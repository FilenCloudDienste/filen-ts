/// <reference lib="webworker" />
import * as Comlink from "comlink"
import {
	UnauthClient,
	PauseSignal,
	archiveDefaultName,
	archiveEncoderMemory,
	archiveExtension,
	archiveFormatLevels,
	archiveFormatOfName,
	archiveMaxLevel,
	EntryNameErrorJS,
	encodeName,
	parseName,
	type Client,
	type CachePageState,
	type AnyFile,
	type AnyItemWithContext,
	type ArchiveEntryId,
	type ArchiveFormat,
	type ArchiveLevels,
	type EntryDownloadPhase,
	type CompressFormat,
	type EntryNameErrorKindJS,
	type CopyEntry,
	type CopiedTopLevelItem,
	type ExtractArchiveEntriesParams,
	type ExtractedTopLevelItem,
	type ExtractRoot,
	type ListUpdate,
	type SourceDisposal,
	type StringifiedClient,
	type UserInfo,
	type RegisterParams,
	type CompletePasswordResetParams,
	type ChangePasswordParams,
	type Dir,
	type File,
	type NormalDirsAndFiles,
	type DirsAndFiles,
	type AnyNormalDir,
	type AnyDirWithContext,
	type FileVersion,
	type DirColor,
	type NonRootNormalItemTagged,
	type NonRootDirTagged,
	type DirPublicLinkRW,
	type FilePublicLink,
	type DirSizeResponse,
	type GetItemPathResult,
	type Contact,
	type BlockedContact,
	type ContactRequestIn,
	type ContactRequestOut,
	type SharedRootDirsAndFiles,
	type SharedRootDir,
	type SharedDir,
	type SharedRootItem,
	type SharingRole,
	type Note,
	type NoteTag,
	type NoteHistory,
	type NoteParticipant,
	type NoteType,
	type DuplicateNoteResponse,
	type AddTagToNoteResponse,
	type EmbeddedPreviewResult,
	type ManagedFuture,
	type TransferNetState,
	type SocketEvent,
	type ListenerHandle,
	type Chat,
	type ChatMessage,
	type ChatMessagePartial,
	type ChatTypingType,
	type LinkedFile,
	type DirPublicInfo,
	type AnyLinkedDir,
	type AnyLinkedDirWithContext,
	type DirPublicLink,
	type NonRootLinkedItem,
	type LinkedDirsAndFiles,
	type UserPersonalUpdateInfo,
	type GdprInfo,
	type UserEvent,
	type UserEventResult,
	type JsClientConfig,
	type LockEvent,
	type LockId
} from "@filen/sdk-rs"
import { isOfflineReadable, offlineFilesApi, suspendOfflineFile } from "@/workers/offlineFiles"
import { readLocalRange } from "@/workers/localRead"
import {
	InFlight,
	isUuid,
	nameCollisionKey,
	resolveUploadName,
	run,
	runTimeout,
	transferRetryStateOf,
	type SdkNameRules,
	type TransferRetryState,
	type UploadName
} from "@filen/shared"
import {
	asErrorDTO,
	isOwnDirectoryGoneError,
	toErrorDTO,
	PARENT_NOT_FOUND_PREFIX,
	DIRECTORY_NOT_FOUND_PREFIX,
	SHARED_DIRECTORY_NOT_FOUND
} from "@/lib/sdk/errors"
import {
	compressReportToDTO,
	copyReportToDTO,
	copyUpdateToDTO,
	extractReportToDTO,
	listReportToDTO,
	type CompressReportDTO,
	type CopyReportDTO,
	type CopyUpdateDTO,
	type ExtractReportDTO,
	type ListReportDTO
} from "@/lib/sdk/jobErrors"
import { log, type LogEntry } from "@/lib/log"
import { PROGRESS_THROTTLE_MS, throttle } from "@filen/shared/throttle"
import {
	applyDirectoryEvent,
	cacheDirs,
	cachedAncestors,
	cacheSharedDirContext,
	classifyUnderRoot,
	clearDirectoryCache,
	evictDirs,
	forgetFoundDirs,
	getCachedDir,
	getCachedName,
	getSharedDirContext,
	isNameUnverified,
	isOutsideRoot,
	markNamesUnverified,
	markNameVerified,
	type SharedDirContext
} from "@/features/drive/lib/cache"
import { resolveDirectoryRoute, type DirectoryRouteState } from "@/features/drive/lib/directoryRoute"
import {
	coalesceSharedPathDeps,
	createSharedPathInFlight,
	resolveSharedDirContext,
	type SharedPathDeps,
	type SharedPathHint,
	type SharedPathInFlight
} from "@/features/drive/lib/sharedPath"
import { lookupDirectoryName } from "@/features/drive/lib/directoryName"
import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { isPhotoCandidate } from "@/features/photos/lib/predicate"
import { slideKindOf } from "@/features/preview/lib/slideshow.logic"
import { NO_HIDING, orderSlideshowFiles, type SlideshowOrderRules } from "@/features/preview/lib/slideshowOrder"
import { FLAT_LISTING_KINDS, type FlatListingKind } from "@/features/drive/lib/flatListing"
import { THUMB_CACHE_CAP, type ThumbnailCopy } from "@/features/drive/lib/thumbnails.logic"
import {
	DRIVE_THUMB_STORE,
	copyThumbs,
	holdThumbWrites,
	removeStaleThumbGenerations,
	storeCapSweeper,
	writeStoreEntry,
	writeThumb,
	type StoreCapSweeper
} from "@/workers/thumbStore"
import { ART_CACHE_CAP, ART_STORE, type ArtSlotCode } from "@/features/videos/lib/artStore.logic"
import { isLinkThumbTab, linkThumbStore } from "@/features/publicLinks/lib/thumbCache.logic"
import {
	createSearchEngine,
	type QueryTiming,
	type SearchPush,
	type SearchQueryProgress,
	type SearchQueryResult,
	type SequencedSnapshotDTO
} from "@/workers/searchEngine"
import { createLinkedSearch, type LinkedSearchRange, type LinkedSearchRequest } from "@/workers/linkedSearch"
import { createListBatcher } from "@/workers/archiveListPacker"
import { createArchiveReaders, readerClosed, settleEntryReport } from "@/workers/archiveReaders"
import { cancelledError } from "@/lib/abort"
import { readAheadBudget, type EntryReadPlan } from "@/lib/sdk/archiveListing"
import type { PackedEntryBatch } from "@/lib/sdk/archiveListing"
import type { TransferClientConfig } from "@/features/settings/lib/transferConfig"
import { readAudioMetadata as parseAudioMetadata, type AudioMetadataDeps, type AudioMetadataResult } from "@/workers/audioMetadata"
import { createMemorySink, toRawPreviewResult, type RawPreviewResult } from "@/features/preview/lib/rawPreview.logic"
import { probeSource, probeVideo, type ProbeTier, type VideoProbe } from "@filen/shared/videos"
import { asByteStream } from "@/lib/media/imageSniff"
import {
	clientFromStringified,
	compiledSdkModule,
	exposeWithErrorDTOs,
	initSdk,
	setSdkNetworkOnline,
	startThreadPool
} from "@/workers/sdkRuntime"
import { EarlyCancels } from "@/workers/earlyCancels"
import { exposeRangePort } from "@/lib/media/rangePort"
import { serveFileSyncRange } from "@/lib/media/syncRangeServe"
import type { AbortableReadRange } from "@/lib/media/blockCache"
import { originKey, originWhole, requireOriginAccess, type ByteOrigin, type EntryAccessKind, type OriginAccess } from "@/lib/sdk/byteOrigin"
import {
	clearEntryReaders,
	entryReader,
	originFile,
	originSource,
	registerEntryReader,
	releaseEntryReader,
	type EntryReaderEvents,
	type FileReadClient,
	type OriginSource,
	type OriginSourceDeps
} from "@/workers/originSource"
import { crc32 } from "@filen/office/core/opc"
import { savePortReader } from "@filen/shared/savePort"
import { savePortStream } from "@/lib/media/savePortStream"
import {
	ORIENTATION_HEAD_MAX,
	ORIENTATION_REWRITE_UNAVAILABLE,
	orientationRewriteStream
} from "@/features/preview/imageEdit/orientationRewrite"
import { rewriteOrientationHead } from "@/features/preview/imageEdit/lib/jpegMeta"
import type { Orientation } from "@/features/preview/imageEdit/types"
import { WalkCoordinator } from "@/workers/walkCoordinator"
import { noteFoundDir, resolveParentDir as resolveParentDirFrom } from "@/workers/parentDir"
import { VideoIndexEngine, type IndexRootConfig } from "@/workers/videoIndex/engine"
import { opfsCatalogStore, opfsSnapshotStore } from "@/workers/videoIndex/snapshotStore"
import { dirName } from "@/workers/videoIndex/rootIndex.logic"
import { type FileTurnBroker, forwardTurnPause, setFileTurnBroker, takeFileTurn } from "@/workers/fileTurns"
import type {
	TitleArtCandidates,
	VideoCorrectionTarget,
	VideoIndexUpdate,
	VideoRootStatus,
	VideoTitleDetail,
	VideoTitleView
} from "@/workers/videoIndex/view.logic"
import type {
	FactsResult,
	FactsUpdate,
	GridPage,
	GridQuery,
	HomeQuery,
	HomeResult,
	SearchResult,
	WatchUpdate
} from "@/workers/videoIndex/catalog.logic"
import {
	archivePassword,
	COMPRESS_EVENT_CAPS,
	createEventCapper,
	EXTRACT_EVENT_CAPS,
	runOrderedJob,
	slimCompressUpdate,
	slimExtractUpdate,
	type CompressJobUpdate,
	type ExtractJobUpdate,
	type JobControls
} from "@/workers/driveJobRunner"

export type { CompressJobUpdate, ExtractJobUpdate } from "@/workers/driveJobRunner"
export type { SlimExtractEvent } from "@/lib/sdk/jobErrors"

// NEITHER a fixed `/` nor `/assets/`: the wasm holds a RELATIVE `./filen-sdk-worker-thread.js`
// (verified via `strings` over sdk-rs_bg.wasm) which it passes to `new Worker(...)`, so the
// async-runtime thread worker resolves against THIS worker's own `self.location` directory —
// observed `/src/workers/` in dev and `/assets/` in the build. The artifact plugin serves the SDK
// files at whatever directory the worker sits in (basename-match in dev; copy to the assets dir in
// the build). Our own wasm `init` URL below is likewise resolved against `self.location`, so it and
// the thread workers share one `sdk-rs_bg.wasm` fetch.
// `opfs` is never returned by this worker's own boot() below — the storage worker lives elsewhere
// (db.worker.ts, orchestrated main-thread by @/lib/sdk/boot's explicit post-boot storage probe) — but
// the reason lives in THIS union so the boot store's `BootReason` (derived from it, kept in lockstep)
// stays the single source of truth for every boot-failure reason the app can hit, wherever it's
// actually detected.
export type BootResult =
	| { ok: true; threads: number }
	| { ok: false; reason: "artifacts" | "coi" | "pool" | "async-runtime" | "opfs"; detail: string }

let client: Client | null = null

// The config every UnauthClient this worker creates (withUnauth, injectClient) is built with: boot's one
// setClientConfig call, before the first login/session-resume, sets it from the persisted Advanced settings
// (features/settings/lib/transferConfig.ts, read on the main thread since it needs kv access). A transfer
// preset changed later reaches the signed-in client through its live setters (applyTransferConfig) and is
// merged in here for every client built after it.
let clientConfig: JsClientConfig = {}

// Signed out, the reachability probe's unauthed client and its last health call (sdkApi.health); freed on sign-in
// once that call settled, since freeing a handle mid-call is not verified safe.
let probeUnauth: UnauthClient | null = null
let probeUnauthCall: Promise<void> = Promise.resolve()

function releaseProbeUnauth(): void {
	const prev = probeUnauth

	if (prev === null) {
		return
	}

	probeUnauth = null

	void probeUnauthCall.then(() => {
		prev.free()
	})
}

// Single instance for this worker's lifetime — the cache-backed search's own handle registry, token
// supersession, and configure-once guard (searchEngine.ts).
const searchEngine = createSearchEngine()

// The public directory link's search: one recursive listing held for the page (linkedSearch.ts).
const linkedSearch = createLinkedSearch((dir, link, onProgress) =>
	withLinkedUnauth(unauth => unauth.listLinkedDirRecursive(dir, link, onProgress))
)

// Every transfer's stop and pause, keyed by its id. Upload, download and drive job ids are all random
// uuids, so one map serves every direction.
const transferControls = new Map<string, JobControls>()

// A drive job's controls span the job, not one call: a retry after a storage refusal is the same job,
// so a stop or pause made between its calls still holds. releaseJob frees them once the job is over.
function jobControls(jobId: string): JobControls {
	let controls = transferControls.get(jobId)

	if (controls === undefined) {
		controls = { abort: new AbortController(), pause: new PauseSignal() }
		transferControls.set(jobId, controls)
	}

	return controls
}

// The single realtime socket listener for the app's lifetime — the wasm handle returned by
// addEventListener, kept module-level like the transfer registries above. The SDK owns the socket's
// own reconnect (it emits "reconnecting"/"authSuccess" SocketEvents through this same listener; the
// handle survives those internal reconnects, so there is NO re-subscription machinery here; once another
// client is made live, the page subscribes again, SocketBridge.restart). Tied to the live client: freed in
// releaseClient/adoptClient so a listener from a torn-down session never dangles. `.free()` is the wasm
// disposal (ListenerHandle, not the uniffi `.uniffiDestroy()`).
let socketListener: ListenerHandle | null = null

// Counts subscribeToSocket and unsubscribeFromSocket calls: an earlier call's late handle is freed, its events dropped.
let socketSubscription = 0

// Free the live socket listener, if any. Idempotent. Shared by unsubscribeFromSocket and by the
// client-lifecycle paths (releaseClient/adoptClient) so a session teardown/swap can never leave a
// handle bound to a freed client.
function freeSocketListener(): void {
	socketListener?.free()
	socketListener = null
}

// The main thread's mirror of owed locks (lib/sdk/owedLocks.ts), set once at startup as the caller's Comlink.proxy.
// Every client this worker makes live reports its lock events to it.
let lockSink: ((event: LockEvent) => void) | null = null

// How long a deliberate sign-out waits for the client's lock releases before the wipe goes on; a release still
// unanswered then lapses by its lease TTL.
const SIGN_OUT_LOCK_RELEASE_TIMEOUT_MS = 3_000

// How long a user's sign-out waits for the persisted search cache to be deleted; a purge still running then is
// recorded in OPFS and carried out by the next tab to open the cache.
const SIGN_OUT_CACHE_PURGE_TIMEOUT_MS = 5_000

// What the page last reported of its lifecycle (lib/sdk/cachePageState.ts), which is its state now: the page reports
// its visibility at install and each report after it is the state it moves to. The search cache's worker hears none
// of the page's events; the tab holding an account's shared cache hands it to a visible tab by them. Each client made
// live is told it, so a sign-in while the page is hidden starts from the page's real state.
let cachePageState: CachePageState = "visible"

function applyCachePageState(c: Client): void {
	try {
		c.setCachePageState(cachePageState)
	} catch (e) {
		log.warn("sdk.worker", "setCachePageState failed", e)
	}
}

// The listener goes with the client: a freed client reports nothing more, and the next one is attached anew.
function attachLockSink(c: Client): void {
	const sink = lockSink

	if (sink === null) {
		return
	}

	c.setLockListener(event => {
		sink(event)
	}).catch((e: unknown) => {
		log.error("sdk.worker", "setLockListener failed", e)
	})
}

// One upload/download call's controls: registered before fn's first await, so a stop or pause sent
// meanwhile finds them, then evicted and freed on any exit.
async function withTransferControls<T>(transferId: string, fn: (managedFuture: ManagedFuture) => Promise<T>): Promise<T> {
	const controls: JobControls = { abort: new AbortController(), pause: new PauseSignal() }
	transferControls.set(transferId, controls)

	try {
		return await fn({ abortSignal: controls.abort.signal, pauseSignal: controls.pause })
	} finally {
		transferControls.delete(transferId)
		controls.pause.free()
	}
}

// Byte progress of uploads and downloads crosses to the page through ONE sink (setProgressSink), not a
// Comlink proxy (and its MessageChannel) per transfer: each transfer's latest count is kept by id and the
// lot posted every PROGRESS_THROTTLE_MS, which the page applies in one store write. An op awaits the post
// carrying its own last count before it returns, so its final bytes are in the store before it settles: the
// sink's port and this worker's own are different channels, with no order between them. A directory run's
// file is the exception (see uploadFile). A transfer's retry states (the SDK's onNetworkState, changes only) ride the
// same posts: the latest per id, null once it moves again.
let progressSink: ((bytesById: Record<string, number>, statesById: Record<string, TransferRetryState | null>) => unknown) | undefined
let pendingProgress = new Map<string, number>()
let pendingStates = new Map<string, TransferRetryState | null>()
let progressTimer: ReturnType<typeof setTimeout> | undefined
let progressPosted: Promise<unknown> = Promise.resolve()

function postProgress(): Promise<unknown> {
	if (progressTimer !== undefined) {
		clearTimeout(progressTimer)

		progressTimer = undefined
	}

	if ((pendingProgress.size === 0 && pendingStates.size === 0) || progressSink === undefined) {
		return progressPosted
	}

	const bytesById = Object.fromEntries(pendingProgress)
	const statesById = Object.fromEntries(pendingStates)

	pendingProgress = new Map()
	pendingStates = new Map()
	// The page may be gone: nothing is waiting for its answer then.
	progressPosted = Promise.resolve(progressSink(bytesById, statesById)).catch(() => undefined)

	return progressPosted
}

// The `progress` an op hands the SDK for `transferId`.
function progressTo(transferId: string): (bytes: bigint) => void {
	return bytes => {
		if (progressSink === undefined) {
			return
		}

		pendingProgress.set(transferId, Number(bytes))
		scheduleProgress()
	}
}

function scheduleProgress(): void {
	progressTimer ??= setTimeout(() => {
		void postProgress()
	}, PROGRESS_THROTTLE_MS)
}

// The `onNetworkState` an op hands the SDK for `transferId`.
function netStateTo(transferId: string): (state: TransferNetState) => void {
	return state => {
		if (progressSink === undefined) {
			return
		}

		pendingStates.set(transferId, transferRetryStateOf(state.type))
		scheduleProgress()
	}
}

// The SDK reports progress every 64 KiB and each call is a round trip to the page, so it is throttled
// here. finish() posts the last value before the op returns; calls after it (zip progress can land
// after the op resolves) go straight through.
function throttledProgress<Args extends unknown[]>(
	target: (...args: Args) => void
): { progress: (...args: Args) => void; finish: () => void } {
	const throttled = throttle(target, PROGRESS_THROTTLE_MS)
	let done = false

	return {
		progress: (...args) => {
			if (done) {
				target(...args)
				return
			}

			throttled(...args)
		},
		finish: () => {
			done = true
			throttled.flush()
		}
	}
}

// A copy's callbacks as one stream to the caller (runOrderedJob).
export type CopyJobEvent = { type: "update"; update: CopyUpdateDTO } | { type: "created"; item: CopiedTopLevelItem }

// Nothing cleans up after a copy the tab closed on, so the planned items are not asked for. Updates and
// the report carry live SDK errors, lifted to DTOs here before they cross.
function copyCallbacks(deliver: (event: CopyJobEvent) => void): Pick<Parameters<Client["copyItems"]>[0], "onUpdate" | "onTopLevelCreated"> {
	return {
		onUpdate: update => {
			deliver({ type: "update", update: copyUpdateToDTO(update) })
		},
		onTopLevelCreated: item => {
			// Resolvable as a parent right away, like a directory createDirectory made.
			if (item.item.type === "dir") {
				cacheDirs([item.item])
			}

			deliver({ type: "created", item })
		}
	}
}

// Where a job's result goes: an owned directory by uuid (`null` the root), or one the caller holds, as a
// failed extract's retry does.
export type JobDestinationRef = { uuid: string | null } | { dir: AnyNormalDir }

export interface CompressJobParams {
	items: AnyItemWithContext[]
	destinationUuid: string | null
	// Ends in the format's extension (archiveFormatInfo).
	name: string
	format: CompressFormat
	maxBytes: number | undefined
	dispose: SourceDisposal | undefined
}

export type CompressJobEvent = { type: "update"; update: CompressJobUpdate } | { type: "archiveCreated"; archive: File }

export interface ExtractJobParams {
	archive: AnyFile
	destinationUuid: string | null
	root: ExtractRoot
	maxBytes: number | undefined
	skipMacMetadata: boolean | undefined
	dispose: SourceDisposal | undefined
}

export interface ExtractEntriesJobParams {
	archive: AnyFile
	entries: ArchiveEntryId[]
	base: string
	destination: JobDestinationRef
	root: ExtractRoot
	maxBytes: number | undefined
	skipMacMetadata: boolean | undefined
}

export type ExtractJobEvent = { type: "update"; update: ExtractJobUpdate } | { type: "topLevelBatch"; items: ExtractedTopLevelItem[] }

// What a reader's listing delivers (the reader was opened skipping macOS metadata).
export interface ListJobParams {
	// false leaves the entries out altogether, as a relist that only checks a password does.
	deliverEntries: boolean
	// The batches carried every entry already; the report repeats up to 10 000 of them.
	keepReportEntries: boolean
}

export type ListJobEvent = { type: "update"; update: ListUpdate } | { type: "entries"; batch: PackedEntryBatch }

// One file of a zip, 7z or RAR, or a compressed tar's member, from its listing.
export interface EntryJobParams {
	archive: AnyFile
	entry: ArchiveEntryId
	// The listed skippedBytes of a solid block entry the user accepted, 0 for any other: never null, which
	// would let the SDK decode any amount.
	maxSolidSkip: number
}

export interface EntryProgress {
	phase: EntryDownloadPhase
	bytesWritten: number
}

export interface ArchiveFormatInfo {
	extension: string
	levels: ArchiveLevels | null
	// The highest level the client's codec memory budget runs; null when none does or the format has none.
	maxLevel: number | null
	// null for a level the format does not take.
	encoderMemory: number | null
}

export interface ArchiveNameInfo {
	format: ArchiveFormat | null
	defaultName: string
}

// What both extract calls share, the update and top-level callbacks bound per SDK call (the event caps
// count per call, as the SDK's report does).
function extractJobOptions(
	maxBytes: number | undefined,
	skipMacMetadata: boolean | undefined,
	deliver: (event: ExtractJobEvent) => void
): Pick<ExtractArchiveEntriesParams, "maxBytes" | "skipMacMetadata" | "onUpdate" | "onTopLevelBatch"> {
	const capper = createEventCapper(EXTRACT_EVENT_CAPS)

	return {
		...(maxBytes !== undefined ? { maxBytes } : {}),
		...(skipMacMetadata !== undefined ? { skipMacMetadata } : {}),
		onUpdate: update => {
			deliver({ type: "update", update: slimExtractUpdate(update, capper) })
		},
		onTopLevelBatch: items => {
			// Resolvable as parents right away, like a directory createDirectory made.
			const dirs: Dir[] = []

			for (const { item } of items) {
				if (item.type === "dir") {
					dirs.push(item)
				}
			}

			cacheDirs(dirs)
			deliver({ type: "topLevelBatch", items })
		}
	}
}

// Per-preview-token AbortController so cancelPreviewDownload(token) can abort an in-flight whole-buffer
// preview fetch. Mirrors transferControls but keyed by the caller-minted preview token, not a transfer id
// — previews are never registered as transfers (no row, no progress), so they get their own registry
// rather than borrowing that one.
const previewAborts = new Map<string, AbortController>()

interface PreviewProgress {
	received: number
	total: number
}

// The whole-buffer reads' progress under the same token, for cancelPreviewDownloadIfEarly.
const previewProgress = new Map<string, PreviewProgress>()

const earlyCancels = new EarlyCancels()

// Every preview-token read registers through here, so one cancelled before it got this far starts aborted.
// An entry read's failure the page answers with a password prompt; any other it hears from the read itself.
function tellPasswordFailure(events: EntryReaderEvents, error: unknown): void {
	const dto = asErrorDTO(error)

	if (dto.kind === "ArchivePasswordRequired" || dto.kind === "ArchiveWrongPassword") {
		events.failed(dto)
	}
}

function registerPreviewAbort(previewToken: string, controller: AbortController): void {
	previewAborts.set(previewToken, controller)

	if (earlyCancels.take(previewToken)) {
		controller.abort()
	}
}

function abortPreview(previewToken: string): void {
	const controller = previewAborts.get(previewToken)

	if (controller === undefined) {
		earlyCancels.add(previewToken)
	} else {
		controller.abort()
	}
}

// A RAW's embedded preview, collected in this worker and handed back as one Blob — structured-cloning
// a Blob hands over a handle, not a byte copy. Registered under the caller's preview token like the
// whole-buffer reads, so cancelPreviewDownload aborts it through the SDK's own ManagedFuture.
async function writeRawPreview(
	previewToken: string,
	write: (params: { writer: WritableStream<Uint8Array>; managedFuture: ManagedFuture }) => Promise<EmbeddedPreviewResult>
): Promise<RawPreviewResult> {
	const controller = new AbortController()
	registerPreviewAbort(previewToken, controller)
	const { writer, chunks } = createMemorySink()
	try {
		return toRawPreviewResult(await write({ writer, managedFuture: { abortSignal: controller.signal } }), chunks)
	} finally {
		previewAborts.delete(previewToken)
	}
}

// A session that keeps scrolling new thumbnails in (Photos) would otherwise grow the cache past its cap
// until the next session; sign-out then deletes every file one by one inside the browser, so the cap is
// also what bounds how long signing out takes. About a thousand writes is ~1/10 of what the cap holds.
const THUMB_WRITES_PER_SWEEP = 1024

// Sweeps the thumbnail cache and removes stale generations once per worker lifetime (the cap sweep again
// every THUMB_WRITES_PER_SWEEP writes) — a long-lived tab's OPFS thumbnail cache still gets cap-enforced
// and stale generations still get reclaimed without every generation paying for a listing pass. Armed
// from storeThumbnail (every persist) AND from both SDK thumbnail ops, because those two can settle
// WITHOUT producing bytes: an "unsupported" / "overBudget" / "corrupt" verdict persists nothing, so a
// session whose only thumbnail work is settled-verdict misses would never reach storeThumbnail and would
// leave the cap unenforced and the stale generations unreclaimed for the tab's whole lifetime.
const thumbSweeper = storeCapSweeper(DRIVE_THUMB_STORE, THUMB_CACHE_CAP, THUMB_WRITES_PER_SWEEP, () => {
	void removeStaleThumbGenerations().catch((e: unknown) => {
		log.warn("sdk.worker", "removeStaleThumbGenerations failed", e)
	})
})

function armThumbSweep(): void {
	thumbSweeper.arm()
}

function noteThumbWrites(count: number): void {
	thumbSweeper.noteWrites(count)
}

// The Videos artwork store: its own directory and cap, never drive's thumbnail tree.
const artSweeper = storeCapSweeper(ART_STORE, ART_CACHE_CAP, THUMB_WRITES_PER_SWEEP)

// A public link's sealed thumbnails, per tab directory (in practice the one tab this worker serves), held to the
// drive's cap.
const linkThumbSweepers = new Map<string, StoreCapSweeper>()

function linkThumbSweeper(tab: string): StoreCapSweeper {
	let sweeper = linkThumbSweepers.get(tab)

	if (sweeper === undefined) {
		sweeper = storeCapSweeper(linkThumbStore(tab), THUMB_CACHE_CAP, THUMB_WRITES_PER_SWEEP)
		linkThumbSweepers.set(tab, sweeper)
	}

	return sweeper
}

// One range of a file's decrypted bytes, read through `c`. `interactive`: a read someone waits on (a preview, a
// stream, a probe, a thumbnail), which takes no file place and is never paced; false for an export, which queues
// and is paced like any download.
type FileRangeRead = (
	c: Pick<Client, "downloadFileToWriter">,
	file: AnyFile,
	start: number,
	end: number,
	signal: AbortSignal,
	interactive: boolean,
	progress?: PreviewProgress
) => Promise<Uint8Array>

// readRemoteRange for a session's file, from the desktop offline store's copy when it holds one: the same bytes, with
// no download or decrypt. A copy the route does not serve, or a read that failed twice short of an abort, is suspended
// until the store's next change or OFFLINE_SUSPEND_MS (offlineFiles.ts) and read through the SDK meanwhile. Anonymous
// reads (public links, linked items) never come here.
async function readFileRange(
	c: Pick<Client, "downloadFileToWriter">,
	file: AnyFile,
	start: number,
	end: number,
	signal: AbortSignal,
	interactive: boolean,
	progress?: PreviewProgress
): Promise<Uint8Array> {
	if (isOfflineReadable(file.uuid)) {
		// A failed read is tried once more before the SDK: a transient route error must not cost a download.
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				// A window past the end reads what the copy has, as the SDK's read does.
				const local = await readLocalRange(
					fetch,
					file.uuid,
					start,
					Math.min(end, Math.max(start, Number(file.size))),
					signal,
					progress
				)

				if (local !== null) {
					return local
				}

				// Not served (the route's 404): no retry.
				break
			} catch (error) {
				if (signal.aborted) {
					throw error
				}

				log.warn("sdk.worker", "stored copy unreadable", error)

				if (progress !== undefined) {
					progress.received = 0
				}
			}
		}

		suspendOfflineFile(file.uuid)

		if (progress !== undefined) {
			progress.received = 0
		}
	}

	return await readRemoteRange(c, file, start, end, signal, interactive, progress)
}

// One range of a file's decrypted bytes, written straight into a buffer of the known size. `progress`
// tracks how much has landed, for a caller that decides on it whether a cancel is still worth it.
async function readRemoteRange(
	c: Pick<Client, "downloadFileToWriter">,
	file: AnyFile,
	start: number,
	end: number,
	signal: AbortSignal,
	interactive: boolean,
	progress?: PreviewProgress
): Promise<Uint8Array> {
	const out = new Uint8Array(end - start)
	let offset = 0
	const writer = new WritableStream<Uint8Array>({
		write(chunk) {
			if (offset + chunk.length > out.length) {
				throw new Error("range read overran its window")
			}

			out.set(chunk, offset)
			offset += chunk.length

			if (progress !== undefined) {
				progress.received = offset
			}
		}
	})

	await c.downloadFileToWriter({
		file,
		writer,
		start: BigInt(start),
		end: BigInt(end),
		managedFuture: { abortSignal: signal, interactive }
	})

	return offset === out.length ? out : out.subarray(0, offset)
}

// One tier of a video's probe through `read` on `c`. Its progress counts block downloads against the
// walk's current budget, which the walk raises as it learns the header's size, for
// cancelPreviewDownloadUnlessFinishing.
function probeWith(
	read: FileRangeRead,
	c: Pick<Client, "downloadFileToWriter">,
	file: AnyFile,
	tier: ProbeTier,
	previewToken: string
): Promise<VideoProbe | null> {
	return probeRead(Number(file.size), (start, end, signal) => read(c, file, start, end, signal, true), tier, previewToken)
}

// probeWith over any `size`-byte source's range reads.
async function probeRead(size: number, read: AbortableReadRange, tier: ProbeTier, previewToken: string): Promise<VideoProbe | null> {
	const controller = new AbortController()
	const source = probeSource(size, (start, end) => read(start, end, controller.signal), tier)
	const progress: PreviewProgress = {
		get received() {
			return source.blockReads
		},
		get total() {
			return source.blockBudget
		}
	}
	registerPreviewAbort(previewToken, controller)
	previewProgress.set(previewToken, progress)
	try {
		return await probeVideo(source, tier)
	} finally {
		// Only its own entry: the caller may have reused the token for a read registered since.
		if (previewAborts.get(previewToken) === controller) {
			previewAborts.delete(previewToken)
		}

		if (previewProgress.get(previewToken) === progress) {
			previewProgress.delete(previewToken)
		}
	}
}

// Serves `read` on `port` until `lifetime` aborts. `release` runs once the port has shut down and no read is still
// running, so a handle is never freed under a call still running on it.
function exposeTrackedRangePort(port: MessagePort, read: AbortableReadRange, lifetime: AbortController, release?: () => void): void {
	let reading = 0
	const releaseIfDone = () => {
		if (release !== undefined && reading === 0 && lifetime.signal.aborted) {
			release()
			release = undefined
		}
	}

	lifetime.signal.addEventListener("abort", releaseIfDone, { once: true })
	// A token cancelled ahead of the call aborted it already.
	releaseIfDone()
	exposeRangePort(
		port,
		async (start, end, signal) => {
			// A read arriving after shutdown must not touch a handle that may already be freed.
			lifetime.signal.throwIfAborted()
			reading++

			try {
				return await read(start, end, signal)
			} finally {
				reading--
				releaseIfDone()
			}
		},
		lifetime,
		// readChecked: the CRC of what is sent, so a presentation save can check the copies it uploads.
		crc32
	)
}

function fileReadClient(read: FileRangeRead, c: () => Pick<Client, "downloadFileToWriter">, release?: () => void): FileReadClient {
	return {
		// The range port, editors' sources and streams: all interactive.
		readRange: (file, start, end, signal) => read(c(), file, start, end, signal, true),
		release: () => {
			release?.()
		}
	}
}

// The byte layer's reads (originSource.ts). An entry is read through the archive reader its lease names.
const originDeps: OriginSourceDeps = {
	session: () => {
		requireClient()

		// Checked again on every read, so one after sign-out fails at once instead of reaching a freed handle.
		return fileReadClient(readFileRange, requireClient)
	},
	linked: () => {
		const unauth = linkedUnauthClient()

		return fileReadClient(
			readRemoteRange,
			() => unauth,
			() => {
				unauth.free()
			}
		)
	},
	entryReader
}

interface SharedOriginSource {
	readonly source: OriginSource
	users: number
}

// The ports and sync bridges served under one preview token. cancelPreviewDownload(token) ends them all, each one's
// own close ends only itself, and they share one source per origin (an entry's held buffer is read once).
interface OriginServeGroup {
	readonly controller: AbortController
	readonly sources: Map<string, SharedOriginSource>
	users: number
}

const originServeGroups = new Map<string, OriginServeGroup>()

function originServeKey(origin: ByteOrigin): string {
	return `${origin.kind}:${originKey(origin)}`
}

// One served port's or bridge's share of its token's group: its own lifetime, the shared source, and `done`, to be
// called once it has shut down and no read runs on it.
function joinOriginServe(origin: ByteOrigin, previewToken: string): { source: OriginSource; lifetime: AbortController; done: () => void } {
	const key = originServeKey(origin)
	const existing = originServeGroups.get(previewToken)
	const live = existing !== undefined && !existing.controller.signal.aborted ? existing : undefined
	// Made before anything registers, so an origin that cannot be read leaves nothing behind.
	const shared = live?.sources.get(key) ?? { source: originSource(origin, originDeps), users: 0 }
	let group = live

	if (group === undefined) {
		const controller = new AbortController()

		group = { controller, sources: new Map(), users: 0 }
		originServeGroups.set(previewToken, group)
		controller.signal.addEventListener(
			"abort",
			() => {
				if (previewAborts.get(previewToken) === controller) {
					previewAborts.delete(previewToken)
				}
			},
			{ once: true }
		)
		registerPreviewAbort(previewToken, controller)
	}

	const joined = group
	const lifetime = new AbortController()
	const endWithGroup = (): void => {
		lifetime.abort()
	}
	let finished = false

	joined.sources.set(key, shared)
	shared.users++
	joined.users++
	joined.controller.signal.addEventListener("abort", endWithGroup, { once: true })

	if (joined.controller.signal.aborted) {
		lifetime.abort()
	}

	return {
		source: shared.source,
		lifetime,
		done: () => {
			if (finished) {
				return
			}

			finished = true
			joined.controller.signal.removeEventListener("abort", endWithGroup)
			shared.users--

			if (shared.users === 0) {
				joined.sources.delete(key)
				shared.source.release()
			}

			joined.users--

			if (joined.users === 0) {
				if (originServeGroups.get(previewToken) === joined) {
					originServeGroups.delete(previewToken)
				}

				if (previewAborts.get(previewToken) === joined.controller) {
					previewAborts.delete(previewToken)
				}
			}
		}
	}
}

// Serves `origin`'s ranges on `port` under `previewToken` (openOriginRangePort and the file ports that delegate to it):
// ports under one token share its cancel and one source per origin; each lives until its reader closes it.
function serveOriginRangePort(port: MessagePort, origin: ByteOrigin, previewToken: string): void {
	const { source, lifetime, done } = joinOriginServe(origin, previewToken)

	exposeTrackedRangePort(port, source.read, lifetime, done)
}

// Serves `origin`'s blocks into a PDF engine's sync range `buffer` (lib/media/syncRangeServe.ts) until the engine closes
// it, the page releases `readerLock`, or cancelPreviewDownload(previewToken) aborts it. An origin read whole has none.
function serveOriginSyncRange(
	buffer: SharedArrayBuffer,
	port: MessagePort,
	origin: ByteOrigin,
	previewToken: string,
	readerLock: string
): void {
	if (originWhole(origin)) {
		throw new Error("an origin read whole has no sync range")
	}

	const { source, lifetime, done } = joinOriginServe(origin, previewToken)

	serveFileSyncRange(buffer, port, {
		read: source.read,
		length: source.size,
		lifetime,
		readerLock,
		release: done,
		...("locks" in navigator ? { locks: navigator.locks } : {})
	})

	// Cancelled ahead of the call: nothing was served.
	if (lifetime.signal.aborted) {
		done()
	}
}

// The shared frame of both audio-metadata entry points: the abort registry, the cover thumbnail's persist, and the
// transfer of the thumbnail back. The cover is decoded by `makeThumbnail`, the page's thumbnail SDK
// (lib/sdk/thumbnailSdk.ts): this worker never runs a thumbnail decode, whose memory its wasm heap would keep.
async function runAudioMetadata(
	uuid: string,
	previewToken: string,
	skipCover: boolean,
	makeThumbnail: AudioMetadataDeps["makeThumbnail"],
	run: (deps: AudioMetadataDeps) => Promise<AudioMetadataResult>
): Promise<AudioMetadataResult> {
	const controller = new AbortController()
	registerPreviewAbort(previewToken, controller)
	try {
		const result = await run({
			signal: controller.signal,
			skipCover,
			// A copy of the cover alone, transferred: the parse's view may sit in a larger block.
			makeThumbnail: cover => {
				const own = cover.slice()

				return makeThumbnail(Comlink.transfer(own, [own.buffer]))
			},
			storeThumbnail: bytes => {
				armThumbSweep()
				noteThumbWrites(1)
				return writeThumb(uuid, bytes)
			}
		})

		return result.type === "parsed" && result.thumbnail !== null ? Comlink.transfer(result, [result.thumbnail.buffer]) : result
	} finally {
		previewAborts.delete(previewToken)
		;(makeThumbnail as Partial<Comlink.ProxyMethods>)[Comlink.releaseProxy]?.()
	}
}

// Every authed op reads the live Client through this guard. Post-logout `client` is null, so a
// forwarded call would null-deref; failing fast here surfaces a clean DTO at the Comlink boundary
// ("no authenticated client") instead of a raw TypeError.
function requireClient(): Client {
	if (client === null) {
		throw new Error("no authenticated client")
	}
	return client
}

// Adopt a freshly-authenticated Client as the live session, freeing the prior handle first (the
// handle law: any op that replaces `client` releases what it replaces). Called only after the new
// handle is in hand, so a failed auth never destroys the existing session. Every path that makes a
// new client live — login, completePasswordReset, injectClient (session resume, e2e re-seed) —
// funnels through here, so clearing the directory cache in this one place, unconditionally,
// guarantees a fresh session never reads a prior account's cached directories/names — including
// the injectClient case, which can adopt a new client without an explicit logout ever running.
function adoptClient(next: Client): void {
	if (socketListener !== null) {
		// Nothing keeps a walk or the Videos index current until the page subscribes on `next`: a gap like any drop.
		walkCoordinator.invalidate()
		videoIndex.onSocketEvent({ type: "reconnecting" })
	}

	freeSocketListener() // a listener bound to the outgoing client must not outlive it
	// Archive readers and their leases name the outgoing account's archives.
	clearEntryReaders()
	entryLeaseReaders.clear()
	archiveReaders.clear()
	freeWhenIdle(client)
	client = trackCalls(next)
	releaseProbeUnauth()
	clearDirectoryCache()
	attachLockSink(next)
	applyCachePageState(next)
}

// Null the live client FIRST so any subsequent authed op fails fast via requireClient() instead of
// racing the teardown, then free it once its calls still in flight settled (freeWhenIdle). Shared by logout() and by
// any op whose adoptClient() already succeeded but a later step then failed — a caller-visible failure must never
// leave the worker holding a client the caller believes is dead.
function releaseClient(): void {
	freeWhenIdle(detachClient())
}

// Everything releaseClient does but the free: the caller still has the handle, for a last call on it.
function detachClient(): Client | null {
	const prev = client
	client = null
	freeSocketListener() // the socket listener belongs to this client — free it before the client goes
	clearDirectoryCache() // wipe cached names/dirs so a signed-out worker never holds decrypted data
	walkCoordinator.invalidate()
	videoIndex.reset()
	videoIndexUnsubscribe = null
	// Archive readers name archives this session opened.
	clearEntryReaders()
	entryLeaseReaders.clear()
	archiveReaders.clear()
	return prev
}

// The wasm calls each live client has running. An async method borrows its client until it settles, and free() during
// one throws ("attempted to take ownership of Rust value while it was borrowed", uncaught) and leaks the handle. Some
// take no abort (a move waits for drive-write as long as other clients hold it), so a client let go is freed once its
// last call settled.
interface ClientCalls {
	running: number
	onIdle: (() => void) | null
}

const clientCalls = new WeakMap<Client, ClientCalls>()

// `c` behind a counter of its promise-returning calls; every client made live goes through here (adoptClient).
function trackCalls(c: Client): Client {
	const calls: ClientCalls = { running: 0, onIdle: null }
	const settled = (): void => {
		calls.running -= 1

		if (calls.running === 0) {
			calls.onIdle?.()
		}
	}
	// One wrapper per method, made on first use.
	const wrappers = new Map<PropertyKey, (...args: unknown[]) => unknown>()
	const tracked = new Proxy(c, {
		get(target, key) {
			const value: unknown = Reflect.get(target, key)

			if (typeof value !== "function") {
				return value
			}

			let wrapper = wrappers.get(key)

			if (wrapper === undefined) {
				wrapper = (...args: unknown[]): unknown => {
					const result: unknown = Reflect.apply(value, target, args)

					if (result instanceof Promise) {
						calls.running += 1
						result.then(settled, settled)
					}

					return result
				}
				wrappers.set(key, wrapper)
			}

			return wrapper
		}
	})

	clientCalls.set(tracked, calls)

	return tracked
}

function freeWhenIdle(prev: Client | null): void {
	if (prev === null) {
		return
	}

	const calls = clientCalls.get(prev)

	if (calls === undefined || calls.running === 0) {
		prev.free()

		return
	}

	calls.onIdle = () => {
		calls.onIdle = null
		prev.free()
	}
}

// Run an unauthenticated op against a throwaway UnauthClient, releasing it (LIFO defer) whichever way
// the op settles; unwraps the Result so the Comlink boundary sees a thrown ErrorDTO, not a Result.
async function withUnauth<T>(fn: (unauth: UnauthClient) => Promise<T>): Promise<T> {
	const r = await run<T>(async defer => {
		const unauth = UnauthClient.from_config(clientConfig)
		defer(() => {
			unauth.free()
		})
		return fn(unauth)
	})
	if (!r.success) {
		throw r.error
	}
	return r.data
}

// The public-link surface's client: the signed-in session's unauthed view when there is one, else a throwaway.
// Either way a handle of its own, which the caller frees.
function linkedUnauthClient(): UnauthClient {
	return client !== null ? client.getUnauthed() : UnauthClient.from_config(clientConfig)
}

// The readers the page opened (archiveReaders.ts): a public link's through its own client handle, freed with it.
const archiveReaders = createArchiveReaders({
	open: async ({ archive, anon, password, onUpdate, managedFuture }) => {
		const params = { archive, skipMacMetadata: true, onUpdate, managedFuture }

		if (!anon) {
			const reader = await requireClient().openArchiveReader(params, archivePassword(password))

			return {
				reader,
				release: () => {
					reader.free()
				}
			}
		}

		const unauth = linkedUnauthClient()

		try {
			const reader = await unauth.openArchiveReader(params, archivePassword(password))

			return {
				reader,
				release: () => {
					reader.free()
					unauth.free()
				}
			}
		} catch (e) {
			unauth.free()

			throw e
		}
	},
	// Freed alone: it reads through its parent's client handle, which the parent's release frees.
	openNested: async ({ parent, entry, password, managedFuture }) => {
		const reader = await parent.openNested({ entry, managedFuture }, archivePassword(password))

		return {
			reader,
			release: () => {
				reader.free()
			}
		}
	},
	aheadBudget: () => readAheadBudget(clientConfig.archiveRetainedBudget)
})

// The reader each entry lease reads through, by lease id.
const entryLeaseReaders = new Map<string, string>()

// The anon sibling of withUnauth for the public-link (linked-item) surface: runs an op against an
// UnauthClient, but PREFERS the live authed session's getUnauthed() when a visitor happens to be
// signed in — so an already-authed visitor opening someone else's link reuses their own client
// instead of spinning up a second wasm client — and falls back to a throwaway from_config otherwise.
// Both branches yield a distinct UnauthClient handle that is freed on every exit (LIFO defer), the
// same handle discipline withUnauth uses; getUnauthed() returns its own handle to free and doing so
// does not touch the parent client. Result is unwrapped so the Comlink boundary sees a thrown DTO.
async function withLinkedUnauth<T>(fn: (unauth: UnauthClient) => Promise<T>): Promise<T> {
	const r = await run<T>(async defer => {
		const unauth = linkedUnauthClient()
		defer(() => {
			unauth.free()
		})
		return fn(unauth)
	})
	if (!r.success) {
		throw r.error
	}
	return r.data
}

// HEADs run in parallel; the verdict is still the first failure in declaration order.
async function preflightArtifacts(): Promise<string | null> {
	const verdicts = await Promise.all(
		["filen-sdk-worker-thread.js", "sdk-rs.js", "sdk-rs_bg.wasm"].map(async a => {
			try {
				const res = await fetch(new URL(a, self.location.href), { method: "HEAD" })
				return res.ok ? null : `${a}: HTTP ${String(res.status)}`
			} catch (e) {
				return `${a}: ${toErrorDTO(e).label}`
			}
		})
	)
	return verdicts.find(v => v !== null) ?? null // snippets/** has hashed dirs — covered by the pool timeout below
}

// Named (not inlined) so queries/drive.ts's target-mapping helper can import the exact union
// instead of duplicating it.
export type ListDirectoryTarget = { kind: "root" } | { kind: "uuid"; uuid: string } | { kind: FlatListingKind }

// Pseudo-parent sentinels have no navigable ancestry, so getItemPath has nothing to walk and would
// only fail (or stall) resolving them.
const PSEUDO_PARENTS: ReadonlySet<string> = new Set<string>(FLAT_LISTING_KINDS)

// getItemInfo's return shape: getItemPath's path/ancestors flattened up one level. `path` is
// nullable: see getItemInfo's own comment on why the getItemPath call underneath it can fail.
export interface ItemInfoResult {
	path: string | null
	ancestors: Dir[]
}

// Mobile parity (useDriveItems.query.ts's own recursive case): a walk seeded from an owned directory
// only ever surfaces owned dirs in practice, but the wasm return type is still the cross-context
// NonRootDirTagged union (the same shape a shared/linked walk returns through this call), so this
// narrows defensively rather than trusting that by construction. The narrowed arm is structurally a
// `Dir` (the `type` tag is additive), assignable straight through to NormalDirsAndFiles.
// Only the files `keep` admits are returned (every dir is kept and cached for folder paths and isOutsideRoot), so
// the other files of a whole-drive walk are never structured-cloned to the main thread.
function narrowOwnedWalk(
	{ dirs, files }: { dirs: NonRootDirTagged[]; files: NormalDirsAndFiles["files"] },
	keep: (item: DriveItem) => boolean
): NormalDirsAndFiles {
	const normalDirs = ownedWalkDirs(dirs)

	return { dirs: normalDirs, files: files.filter(file => keep(narrowItem(file))) }
}

// A walk's normal dirs, cached.
function ownedWalkDirs(dirs: NonRootDirTagged[]): Extract<NonRootDirTagged, { type: "normal" }>[] {
	const normalDirs = dirs.filter((d): d is Extract<NonRootDirTagged, { type: "normal" }> => d.type === "normal")

	cacheDirs(normalDirs)

	return normalDirs
}

// What a slideshow shows, judged without verdicts (the worker holds none).
function isSlideable(item: DriveItem): boolean {
	return slideKindOf(item, null) !== null
}

// A shared directory's dir+role: the one cached from a prior shared listing, else resolved along `hint`.
async function sharedDirContextOf(c: Client, uuid: string, hint: SharedPathHint | undefined): Promise<SharedDirContext> {
	const context =
		hint === undefined ? getSharedDirContext(uuid) : await resolveSharedDirContext(sharedPathDeps(c, hint.variant), uuid, hint.path)

	if (context === undefined) {
		const error = new Error(`shared directory not found: ${uuid}`)

		// Its name crosses to the page as the error's kind (isDirectoryGoneError).
		error.name = SHARED_DIRECTORY_NOT_FOUND

		throw error
	}

	return context
}

// What a save's upload takes beyond its bytes: a deadline and a cancel token (see uploadFileBytes), and the new
// file's times.
export interface UploadOptions {
	deadlineMs?: number
	abortToken?: string
	created?: bigint
	modified?: bigint
	noExifOverride?: boolean
}

function uploadTimes(options: UploadOptions | undefined): { created?: bigint; modified?: bigint; noExifOverride?: boolean } {
	return {
		...(options?.created === undefined ? {} : { created: options.created }),
		...(options?.modified === undefined ? {} : { modified: options.modified }),
		...(options?.noExifOverride === undefined ? {} : { noExifOverride: options.noExifOverride })
	}
}

// One upload's abort: its own, the deadline's, and the cancel token's (registered until release()).
function uploadControl(options: UploadOptions | undefined): {
	signal: AbortSignal
	aborted: () => boolean
	abort: () => void
	release: () => void
} {
	const controller = new AbortController()
	const token = options?.abortToken
	const signals = options?.deadlineMs === undefined ? [controller.signal] : [controller.signal, AbortSignal.timeout(options.deadlineMs)]

	if (token !== undefined) {
		registerPreviewAbort(token, controller)
	}

	return {
		signal: signals.length === 1 ? controller.signal : AbortSignal.any(signals),
		aborted: () => controller.signal.aborted,
		abort: () => {
			controller.abort()
		},
		release: () => {
			if (token !== undefined && previewAborts.get(token) === controller) {
				previewAborts.delete(token)
			}
		}
	}
}

// Cache-first parent resolve shared by createDirectory/moveDirectory/moveFile: `null` maps to
// client.root() (the only "parent" a create/move can target that isn't itself a real Dir); any other
// uuid goes through resolveParentDir, so concurrent ops into a cold parent share one lookup. Throws when the uuid can't be resolved at all — every caller treats a
// missing parent as a hard failure; there is no sensible partial result for "create/move into a
// directory that doesn't exist".
async function resolveNormalDirParent(c: Client, parentUuid: string | null): Promise<AnyNormalDir> {
	if (parentUuid === null) {
		return c.root()
	}
	const found = await resolveParentDir(c, parentUuid)
	if (found === undefined) {
		throw new Error(`${PARENT_NOT_FOUND_PREFIX}${parentUuid}`)
	}
	return found
}

// A nested shared listing (listSharedDirectory) returns the parent's role too, so the query can
// spread it onto each nested SharedDir/File before narrowing — a nested item is otherwise
// structurally a plain dir/file and can't be classified as shared.
export interface SharedNestedListing {
	dirs: SharedDir[]
	files: File[]
	role: SharingRole
}

// Makes every shared-root dir resolvable by its own uuid for the rest of the session, so browsing
// into one (listSharedDirectory) needs no re-fetch — the shared-listing counterpart of cacheDirs.
// A SharedRootDir carries its own role; a nested SharedDir does not, so its parent's role is stored.
function cacheSharedRootContexts(dirs: readonly SharedRootDir[]): void {
	for (const dir of dirs) {
		cacheSharedDirContext(dir.inner.uuid, { dir, role: dir.sharingRole })
	}
}

// In-flight lookups, keyed on the client that issued them so a lookup still running for a previous
// session can never be joined by the next one.
interface ClientLookups {
	ownedDirs: InFlight<string, Dir | undefined>
	ownedFiles: InFlight<string, File | undefined>
	sharedIn: SharedPathInFlight
	sharedOut: SharedPathInFlight
}
const lookupsByClient = new WeakMap<Client, ClientLookups>()

function lookupsFor(c: Client): ClientLookups {
	let lookups = lookupsByClient.get(c)

	if (lookups === undefined) {
		lookups = {
			ownedDirs: new InFlight(),
			ownedFiles: new InFlight(),
			sharedIn: createSharedPathInFlight(),
			sharedOut: createSharedPathInFlight()
		}
		lookupsByClient.set(c, lookups)
	}

	return lookups
}

// Cache-first owned-dir resolve (the breadcrumb's name lookup, and through resolveParentDir every listing,
// create, upload, copy and move parent not found by name): concurrent asks for the same cold uuid share one getDirOptional. A
// malformed uuid (a hand-edited URL) is simply not found: the SDK would reject it as a conversion
// failure, which reads as a generic error instead of the not-found path.
function resolveOwnedDir(c: Client, uuid: string): Promise<Dir | undefined> {
	const cached = getCachedDir(uuid)

	return cached !== undefined ? Promise.resolve(cached) : readOwnedDir(c, uuid)
}

function readOwnedDir(c: Client, uuid: string): Promise<Dir | undefined> {
	return lookupsFor(c).ownedDirs.coalesce(uuid, async () => {
		const dir = isUuid(uuid) ? await c.getDirOptional(uuid) : undefined

		if (dir !== undefined) {
			cacheDirs([dir])
		}

		return dir
	})
}

// A directory about to be read or walked as a library root, undefined when it is gone or in the trash. trashDirectory
// caches the SDK's returned Dir (parent "trash"), and a restore made elsewhere may have been missed, so a trashed one is
// asked of the server before it is given up.
async function resolveLiveDir(c: Client, uuid: string): Promise<Dir | undefined> {
	const cached = getCachedDir(uuid)
	const dir = cached === undefined || cached.parent === "trash" ? await readOwnedDir(c, uuid) : cached

	return dir?.parent === "trash" ? undefined : dir
}

// The user's own file behind a Shared by me row: the SDK's shared listings name no stable id, without which it refuses a
// file for every drive operation. The lookup only answers for the caller's own files, so a file someone else shared or
// a linked one stays refused. `inTrash`: the file is expected there (a restore), where it is gone for anything else.
async function ownedFile(c: Client, file: File, inTrash = false): Promise<File> {
	if (file.stableUUID !== undefined) {
		return file
	}

	const { uuid } = file
	const own = await lookupsFor(c).ownedFiles.coalesce(uuid, async () => (isUuid(uuid) ? await c.getFileOptional(uuid) : undefined))

	if (own === undefined || (own.parent === "trash" && !inTrash)) {
		const error = new Error(`file not found: ${uuid}`)

		// Its name crosses to the page as the error's kind, which has a text (locales/en/errors.ts).
		error.name = "FileNotFound"

		throw error
	}

	return own
}

function resolveParentDir(c: Client, uuid: string): Promise<AnyNormalDir | undefined> {
	return resolveParentDirFrom(uuid, dirUuid => resolveOwnedDir(c, dirUuid))
}

// The walk's ancestors are exactly the crumbs a reveal or Location click then renders, so caching them
// lets that breadcrumb resolve without a lookup of its own.
async function cachedItemPath(c: Client, item: Dir | File): Promise<GetItemPathResult> {
	const result = await c.getItemPath(item)

	cacheDirs(result.ancestors)

	return result
}

// Binds resolveSharedDirContext (features/drive/lib/sharedPath.ts) to this worker's live client and
// its own in-memory context map, coalescing concurrent walks over the same chain.
function sharedPathDeps(c: Client, variant: "sharedIn" | "sharedOut"): SharedPathDeps {
	return coalesceSharedPathDeps(
		{
			getContext: getSharedDirContext,
			listRootDirs: async () => (variant === "sharedIn" ? await c.listInShared() : await c.listOutShared(undefined)).dirs,
			cacheRootContexts: cacheSharedRootContexts,
			listChildDirs: async context => (await c.listSharedDir(context.dir, context.role)).dirs,
			cacheChildContext: cacheSharedDirContext
		},
		lookupsFor(c)[variant]
	)
}

// The SDK's `File` type import above shadows the ambient DOM `File` by name — a type-only import
// only occupies the type namespace, so the VALUE binding `File` (never imported) still resolves to
// the global constructor, and this alias recovers its instance type for the one op that needs it.
type BrowserFile = InstanceType<typeof File>

// Recursive listings, one per directory at a time, shared by Photos and the Videos index. A trashed or
// unresolvable directory is not found, as for any other walk.
const walkCoordinator = new WalkCoordinator<DirsAndFiles>(async dirUuid => {
	const c = requireClient()
	const driveRoot = c.root()

	// The whole drive: the root is no Dir, so it is walked as the client's own Root, never looked up.
	if (dirUuid === driveRoot.uuid) {
		return c.listDirRecursive(driveRoot, () => undefined)
	}

	const dir = await resolveLiveDir(c, dirUuid)

	// A trashed root is just as unreachable to a recursive walk as a deleted one, and the server would only refuse to list
	// it. One trashed or deleted elsewhere while events were missed is still cached as live, and that refusal is how it is
	// found gone (isOwnDirectoryGoneError).
	if (dir === undefined) {
		throw new Error(`${DIRECTORY_NOT_FOUND_PREFIX}${dirUuid}`)
	}

	return c.listDirRecursive(dir, () => undefined)
})

function isGoneWalkError(e: unknown): boolean {
	return isOwnDirectoryGoneError(asErrorDTO(e))
}

// The directories above `uuid`, nearest first and through the drive root, read from the server; `gone` when it is gone or
// sits below a trashed one, where the list ends. A trashed directory is flagged before its event, what it held only
// later, so until then only its ancestors tell; the directory cache can't, as it may predate a move.
async function readAncestors(c: Client, uuid: string): Promise<{ ancestors: string[]; gone: boolean }> {
	const driveRootUuid = c.root().uuid
	const ancestors: string[] = []
	let current = uuid

	while (current !== driveRootUuid && isUuid(current)) {
		const dir = await c.getDirOptional(current)

		if (dir === undefined || dir.parent === "trash") {
			return { ancestors, gone: true }
		}

		cacheDirs([dir])

		if (dir.parent === uuid || ancestors.includes(dir.parent)) {
			break
		}

		current = dir.parent
		ancestors.push(current)
	}

	return { ancestors, gone: false }
}

// Hands the thread back between classification slices without the clamping nested timers get.
const sliceChannel = new MessageChannel()
const sliceWaiters: (() => void)[] = []

sliceChannel.port1.onmessage = () => {
	sliceWaiters.shift()?.()
}

const videoIndex = new VideoIndexEngine({
	async walkRoot(rootUuid, startedAfter) {
		const c = requireClient()
		const driveRoot = c.root()
		const dir = rootUuid === driveRoot.uuid ? null : await resolveLiveDir(c, rootUuid)

		if (dir === undefined) {
			return { type: "gone" }
		}

		try {
			const raw = await walkCoordinator.walk(rootUuid, startedAfter)

			return { type: "ok", name: dir === null ? "" : dirName(dir.meta), raw, ancestors: cachedAncestors(rootUuid) }
		} catch (e) {
			if (isGoneWalkError(e)) {
				return { type: "gone" }
			}

			throw e
		}
	},
	cachedAncestors,
	async readAncestors(rootUuid) {
		return await readAncestors(requireClient(), rootUuid)
	},
	walkMark: () => walkCoordinator.mark(),
	async walkDir(dirUuid, startedAfter) {
		try {
			return await walkCoordinator.walk(dirUuid, startedAfter)
		} catch (e) {
			if (isGoneWalkError(e)) {
				return null
			}

			throw e
		}
	},
	async lastDriveEventId() {
		return (await requireClient().getLastEventIds()).drive
	},
	driveRoot: () => client?.root().uuid ?? null,
	getFile(uuid) {
		return isUuid(uuid) ? requireClient().getFileOptional(uuid) : Promise.resolve(undefined)
	},
	store: opfsSnapshotStore,
	catalogStore: opfsCatalogStore,
	now: () => Date.now(),
	yieldSlice: () =>
		new Promise(resolve => {
			sliceWaiters.push(resolve)
			sliceChannel.port2.postMessage(null)
		})
})

let videoIndexUnsubscribe: (() => void) | null = null

// The wasm name rules, null for a refused name. Its error is freed here: nothing reads it.
function nameOrNull(check: (name: string) => string, name: string): string | null {
	try {
		return check(name)
	} catch (e) {
		if (!(e instanceof EntryNameErrorJS)) {
			throw e
		}

		e.free()

		return null
	}
}

const SDK_NAME_RULES: SdkNameRules = {
	parse: name => nameOrNull(parseName, name),
	encode: name => nameOrNull(encodeName, name)
}

const api = {
	// The desktop offline store's stored file uuids (workers/offlineFiles.ts).
	...offlineFilesApi,
	async boot({ threads }: { threads: number }): Promise<BootResult> {
		// The wasm download overlaps the preflight; the preflight verdict still wins over an init failure.
		const initializing = initSdk(null) // same base as the runtime spawn — no double download
		void initializing.catch(() => undefined) // a rejection discarded by a failed preflight is not unhandled
		const missing = await preflightArtifacts()
		if (missing !== null) {
			return { ok: false, reason: "artifacts", detail: missing }
		}
		await initializing
		if (!self.crossOriginIsolated) {
			return { ok: false, reason: "coi", detail: "crossOriginIsolated=false" }
		}
		// initThreadPool HANGS (not rejects) on a snippets 404 — the timeout surfaces it as a pool error.
		const pool = await startThreadPool(threads)
		if (!pool.success) {
			return { ok: false, reason: "pool", detail: toErrorDTO(pool.error).label }
		}
		return { ok: true, threads }
	},
	// The compiled SDK module, handed to the thumbnail worker (lib/sdk/thumbnailSdk.ts) so its start skips the compile.
	wasmModule(): WebAssembly.Module | null {
		return compiledSdkModule()
	},
	login(params: { email: string; password: string; twoFactorCode?: string }): Promise<StringifiedClient> {
		return withUnauth(async unauth => {
			const next = await unauth.login(params) // LoginParams object (verified .d.ts); 2FA via exception-driven re-call
			adoptClient(next)
			// adoptClient already made `next` the live client; if stringify throws, the caller sees a
			// throw and treats login as failed, so release the client it believes is dead. `await` is
			// load-bearing: a bare `return next.toStringified()` would settle outside this try and escape
			// the catch.
			try {
				return await next.toStringified()
			} catch (e) {
				releaseClient()
				throw e
			}
		})
	},
	register(params: RegisterParams): Promise<void> {
		return withUnauth(unauth => unauth.register(params))
	},
	startPasswordReset(email: string): Promise<void> {
		return withUnauth(unauth => unauth.startPasswordReset(email))
	},
	completePasswordReset(params: CompletePasswordResetParams): Promise<StringifiedClient> {
		// Post-reset auto-login: keep the returned Client live (mirrors login), so the caller lands
		// authed and re-persists the fresh blob.
		return withUnauth(async unauth => {
			const next = await unauth.completePasswordReset(params)
			adoptClient(next)
			// See login: release the just-adopted client if the post-adopt stringify throws, and `await`
			// so the rejection is caught here rather than escaping the try.
			try {
				return await next.toStringified()
			} catch (e) {
				releaseClient()
				throw e
			}
		})
	},
	resendRegistrationConfirmation(email: string): Promise<void> {
		return withUnauth(unauth => unauth.resendRegistrationConfirmation(email))
	},
	injectClient(blob: StringifiedClient): void {
		adoptClient(clientFromStringified(blob, clientConfig))
	},
	async probeAuthedRead(): Promise<boolean> {
		if (client === null) {
			return false
		}
		const c = client
		// Cheapest authed read (verified .d.ts:1224): a single authenticated round-trip returning plain
		// UserInfo — no wasm handle to free (unlike listDir(root()), which allocates a Root). Proves the
		// injected session actually authenticates against the API.
		const r = await runTimeout(() => c.getUserInfo(), 15_000)
		if (!r.success) {
			throw r.error
		}
		return true
	},
	getUserInfo(): Promise<UserInfo> {
		// bigint fields (ids, storage/quota counters) cross Comlink via structured clone — no boundary
		// serializer.
		return requireClient().getUserInfo()
	},
	// Re-stringifies whatever client is CURRENTLY live, independent of any particular auth flow — same
	// shape as getUserInfo: a plain authed read, no mutation. Today's only caller is the E2E harness's
	// dumpSession hook, which needs the just-authenticated client regardless of whether persistSession's
	// own kv write happened to succeed.
	toStringified(): Promise<StringifiedClient> {
		return requireClient().toStringified()
	},
	async changePassword(params: ChangePasswordParams): Promise<StringifiedClient> {
		const c = requireClient()
		await c.changePassword(params) // mutates the live client in place (re-derives keys)
		// Re-stringify AFTER the mutation so the caller re-persists the new credential fingerprint; the
		// pre-change blob would no longer authenticate.
		return c.toStringified()
	},
	exportMasterKeys(): Promise<string> {
		return requireClient().exportMasterKeys()
	},
	enable2FA(code: string): Promise<string> {
		// Returns the 2FA backup code — the only artifact this app names a "recovery key".
		return requireClient().enable2FAGetRecoveryKey(code)
	},
	async disable2FA(code: string): Promise<void> {
		await requireClient().disable2FA(code)
	},
	async deleteAccount(code?: string): Promise<void> {
		await requireClient().deleteAccount(code)
	},
	// ── Settings/Account ── plain requireClient() pass-throughs, same shape as changePassword/
	// exportMasterKeys above. changeEmail/setNickname/updatePersonalInfo/setVersioningEnabled/
	// setLoginAlertsEnabled/deleteAllVersions/deleteAllItems are all mutations the settings UI never
	// live-exercises in e2e (they mutate or invalidate the shared account, so e2e coverage stays
	// unit/render-only) — wired here regardless so the account cards have a real worker seam to call.
	async changeEmail(password: string, newEmail: string): Promise<void> {
		await requireClient().changeEmail(password, newEmail)
	},
	async setNickname(nickname?: string | null): Promise<void> {
		await requireClient().setNickname(nickname)
	},
	// `buffer` crosses Comlink as a transferable-eligible Uint8Array (structured clone handles it
	// without a boundary serializer, same as every other byte payload on this worker).
	uploadAvatar(buffer: Uint8Array): Promise<string> {
		return requireClient().uploadAvatar(buffer)
	},
	async updatePersonalInfo(info: UserPersonalUpdateInfo): Promise<void> {
		await requireClient().updatePersonalInfo(info)
	},
	async setVersioningEnabled(enabled: boolean): Promise<void> {
		await requireClient().setVersioningEnabled(enabled)
	},
	async setLoginAlertsEnabled(enabled: boolean): Promise<void> {
		await requireClient().setLoginAlertsEnabled(enabled)
	},
	async setAppearOffline(appearOffline: boolean): Promise<void> {
		await requireClient().setAppearOffline(appearOffline)
	},
	// ── Billing ── the checkout URL for a config plan id; the caller opens it.
	createSubscription(planId: number, method: "stripe" | "paypal" | "crypto"): Promise<string> {
		return requireClient().createSubscription(planId, method)
	},
	async cancelSubscription(uuid: string): Promise<void> {
		await requireClient().cancelSubscription(uuid)
	},
	// The PDF crosses back transferred, never copied.
	async generateInvoice(invoiceUuid: string): Promise<Uint8Array> {
		const bytes = await requireClient().generateInvoice(invoiceUuid)

		return Comlink.transfer(bytes, [bytes.buffer])
	},
	// When the withdrawal was received, in millis; a repeated request answers with the first one's time.
	withdrawSubscription(uuid: string, name: string, email: string, lang: "de" | "en"): Promise<bigint> {
		return requireClient().withdrawSubscription(uuid, name, email, lang)
	},
	async deleteAllVersions(): Promise<void> {
		await requireClient().deleteAllVersions()
	},
	async deleteAllItems(): Promise<void> {
		await requireClient().deleteAllItems()
	},
	getGdprInfo(): Promise<GdprInfo> {
		return requireClient().getGdprInfo()
	},
	// `timestamp` is a bigint (event id/cursor) — crosses Comlink via structured clone like every
	// other bigint field on this worker (getUserInfo's storage counters, Dir.timestamp, …).
	getUserEvents(filter?: string | null, timestamp?: bigint | null): Promise<UserEventResult[]> {
		return requireClient().getUserEvents(filter, timestamp)
	},
	// One event by its uuid; rejects on a kind this SDK cannot decode.
	getUserEvent(uuid: string): Promise<UserEvent> {
		return requireClient().getUserEvent(uuid)
	},
	// `listDir`/`getDirOptional`/`createDir` take no cancellation param (unlike mobile's transfer
	// facade) — a stale response from a fast navigation is simply discarded once the query key
	// changes under it, so no AbortSignal plumbing is needed here. `Dir.timestamp`/meta bigints
	// cross Comlink via structured clone, same as getUserInfo — no boundary serializer.
	async listDirectory(target: ListDirectoryTarget): Promise<NormalDirsAndFiles> {
		const c = requireClient()
		const result = await (async (): Promise<NormalDirsAndFiles> => {
			switch (target.kind) {
				case "root":
					return c.listDir(c.root())
				case "recents":
					return c.listRecents()
				case "favorites":
					return c.listFavorites()
				case "trash":
					return c.listTrash()
				case "links":
					// The owned items that carry a public link — a NormalDirsAndFiles like the other flat
					// roots, so its dirs/files narrow to plain directory/file arms.
					return c.listLinkedItems()
				case "uuid": {
					// Cache-first: a directory just listed as part of its own parent's listing, or
					// found by findDirectoryUuid, is already held here, so browsing into it costs zero
					// extra round trips. getDirOptional is the cold-miss fallback for any other uuid.
					const dir = await resolveParentDir(c, target.uuid)
					if (dir === undefined) {
						throw new Error(`${DIRECTORY_NOT_FOUND_PREFIX}${target.uuid}`)
					}
					return c.listDir(dir)
				}
			}
		})()
		// Every returned dir becomes resolvable by uuid for the rest of this session — the next
		// listing into one of them, or a breadcrumb resolving its name, never needs its own round
		// trip. Populated uniformly across every branch (recents/favorites/trash can surface
		// directories too — a favorited or trashed directory browsed into later hits this cache
		// exactly like one reached from a normal listing).
		cacheDirs(result.dirs)
		return result
	},
	// Photos' recursive listing op — there is no flat-listing equivalent on the wasm surface for OWN
	// drive (only the unauth listLinkedDirRecursive, anon-links-only), so this wraps listDirRecursive
	// through the walk coordinator, which a Videos walk of the same root shares. SIGNATURE CAVEAT:
	// unlike listDirectory's uuid case above, this takes no AbortSignal at all — the wasm arm's only
	// params are the dir and a progress callback — so a stale walk from a fast root change is discarded
	// purely by react-query's own key-change semantics (same rationale as listDirectory's own no-signal
	// note), never a worker-side cancel. Returns every dir of the root but only its photo files
	// (narrowOwnedWalk). `trashedDirs`: directories trashed since the last walk; one the root may sit under is looked
	// into first (readAncestors), as the walk alone could still return what the trash hasn't reached yet.
	async listPhotosRecursive(rootUuid: string, trashedDirs: string[] = []): Promise<NormalDirsAndFiles> {
		const c = requireClient()
		const driveRootUuid = c.root().uuid

		if (
			trashedDirs.some(uuid => classifyUnderRoot(rootUuid, uuid, driveRootUuid) !== "nonMember") &&
			(await readAncestors(c, rootUuid)).gone
		) {
			throw new Error(`${DIRECTORY_NOT_FOUND_PREFIX}${rootUuid}`)
		}

		return narrowOwnedWalk(await walkCoordinator.walk(rootUuid), isPhotoCandidate)
	},
	// A slideshow's "include subdirectories" list: the same walk (a settled one is reused), every dir but only
	// slideable files, in the slideshow's order without what the listing hides (sorted here, off the main thread).
	async listSlideshowOwned(dirUuid: string, rules: SlideshowOrderRules): Promise<NormalDirsAndFiles> {
		const walk = await walkCoordinator.walk(dirUuid)
		const dirs = ownedWalkDirs(walk.dirs)

		return { dirs, files: orderSlideshowFiles(dirs, walk.files, rules, isSlideable) }
	},
	// Photos' socket scoping: whether every dir provably sits outside `rootUuid`, and the root not under a
	// directory just trashed, judged from the dir cache alone. Deciding to skip a refetch must never cost a round
	// trip of its own.
	isOutsidePhotosRoot(rootUuid: string, dirUuids: string[], trashedUuid?: string): boolean {
		return isOutsideRoot(dirUuids, rootUuid, requireClient().root().uuid, trashedUuid)
	},
	// Backend directory create is idempotent and case-insensitive: an existing directory with this
	// name under this parent returns ITS uuid rather than erroring (a name clash with a FILE still
	// rejects) — so no pre-check call before a create.
	async createDirectory(parentUuid: string | null, name: string): Promise<Dir> {
		const c = requireClient()
		const parent = await resolveNormalDirParent(c, parentUuid)
		const created = await c.createDir(parent, name)
		cacheDirs([created])
		return created
	},
	// The uuid of the directory named `name` under `parentUuid` (null: the drive root), undefined when absent or
	// trashed: one request by name hash, with no listing, decryption, drive lock or parent lookup. What it finds is a
	// parent from then on without a getDir (resolveParentDir).
	async findDirectoryUuid(parentUuid: string | null, name: string): Promise<string | undefined> {
		const c = requireClient()
		const parent = parentUuid ?? c.root().uuid
		const uuid = await c.findDirUuid(parent, name)

		if (uuid !== undefined) {
			noteFoundDir(uuid, parent)
		}

		return uuid
	},
	// After a socket gap: what findDirectoryUuid found may have been trashed or moved unseen.
	forgetFoundDirectories(): void {
		forgetFoundDirs()
	},
	// Thin getDirOptional pass-through; a malformed uuid is not found (see resolveOwnedDir).
	async getDirectory(uuid: string): Promise<Dir | undefined> {
		return isUuid(uuid) ? requireClient().getDirOptional(uuid) : undefined
	},
	// Thin getFileOptional pass-through — the audio module's dead-track existence check (a playlist
	// entry's drive file may have been trashed/deleted from elsewhere; `undefined` means gone).
	async getFile(uuid: string): Promise<File | undefined> {
		return isUuid(uuid) ? requireClient().getFileOptional(uuid) : undefined
	},
	// A file's current head by its whole-life id, across renames and new versions; a trashed head
	// resolves with a `trash` parent, a permanently deleted one to `undefined`.
	getFileByStableUuid(stableUuid: string): Promise<File | undefined> {
		return requireClient().getFileByStableUuidOptional(stableUuid)
	},
	// ── Upload ───────────────────────────────────────────────────────────────
	// The one seam a browser File and its stream cross into this worker. Parent resolves worker-side
	// (mirror createDirectory); file.stream() is called HERE, not on the main thread — a real Blob
	// stream (Blob.prototype.stream() is available in worker scope), never a hand-rolled one. progress
	// is passed because every upload here reports bytes, not because the boundary demands it — the Rust
	// field is `#[serde(default, with = "serde_wasm_bindgen::preserve")]` and the SDK branches on
	// `progress.is_undefined()`, so the key itself is droppable. Its SHAPE is not: same as
	// downloadFileToWriter, it must stay a plain worker-side fn (progressTo, feeding the page's one sink),
	// never a proxy object (serde-rejected). managedFuture.abortSignal now deserializes here
	// too: 0.4.33 stopped burying managed_future under serde(flatten), so cancelTransfer is a real cancel,
	// same as downloadFileToWriter's own.
	// A file of a directory upload's run (`runId`) shares the run's stop and pause (openTransferRun), so the
	// run's row stops or pauses every file of it at once, the ones not started yet included.
	// In the desktop app each file takes its turn among the host's files at once first (workers/fileTurns.ts), once
	// its parent is resolved, and gives it back when the upload settles.
	async uploadFile(parentUuid: string | null, transferId: string, file: BrowserFile, runId?: string): Promise<File> {
		const c = requireClient()
		const upload = async (managedFuture: ManagedFuture): Promise<File> => {
			const parent = await resolveNormalDirParent(c, parentUuid)
			const turn = takeFileTurn(runId ?? transferId, managedFuture)
			const releaseTurn = turn === null ? null : await turn
			const progress = progressTo(transferId)

			try {
				return await c.uploadFileFromReader({
					parent,
					name: file.name,
					reader: file.stream(),
					// The SDK sizes its read buffer to min(knownSize, 64 KiB): a known size of 0 makes it read
					// into an empty buffer, which the browser's byte stream rejects, so an empty file's upload
					// failed even though the (empty) file had been created. Left unknown, it reads to EOF.
					knownSize: file.size > 0 ? file.size : undefined,
					...(file.type ? { mime: file.type } : {}),
					// Without it the SDK dates the file now. It becomes the creation date too, and the file's own Exif
					// or track dates still replace both.
					...(file.lastModified > 0 ? { modified: BigInt(file.lastModified) } : {}),
					progress,
					onNetworkState: netStateTo(transferId),
					managedFuture
				})
			} finally {
				releaseTurn?.()

				// A run file's settle counts its last bytes itself (settleRunFile), so it costs the page no
				// post of its own; any other upload's last count lands before it returns.
				if (runId === undefined) {
					await postProgress()
				} else {
					pendingProgress.delete(transferId)
					pendingStates.delete(transferId)
				}
			}
		}

		if (runId === undefined) {
			return withTransferControls(transferId, upload)
		}

		const { abort, pause } = jobControls(runId)

		return upload({ abortSignal: abort.signal, pauseSignal: pause })
	},
	// Whole-buffer save for the editable text/code preview — the non-streaming sibling of uploadFile
	// above: a decoded string re-encoded to bytes is already fully in memory on the caller side, so
	// there is no stream/reader to build, no transferId to register, and no progress/abort/pause
	// plumbing (a save is small and immediate, never a tracked transfer). `data` arrives via
	// Comlink.transfer from the caller (features/drive/lib/previewSave.logic.ts) — never structured-cloned.
	// Same cache-first parent resolve as every create/move op; a missing parent throws (caught by the
	// Comlink.expose proxy below, surfaced to the caller as a read-only outcome — mobile parity).
	// Files are never cached in features/drive/lib/cache.ts (directories only — see deleteFilePermanently
	// below), so there is nothing to evict on the old, now-stale uuid the backend rotates in.
	// `options` bounds a background save: `deadlineMs` aborts it once that long has passed (the SDK's own lock
	// wait is otherwise days), and `abortToken` registers it so cancelPreviewDownload(token) aborts it. Its times are
	// the new file's (`noExifOverride`: the file's own Exif dates do not replace them).
	async uploadFileBytes(parentUuid: string | null, data: Uint8Array, name: string, mime: string, options?: UploadOptions): Promise<File> {
		const c = requireClient()
		const parent = await resolveNormalDirParent(c, parentUuid)
		const params = { parent, name, ...(mime ? { mime } : {}), ...uploadTimes(options) }

		if (options?.deadlineMs === undefined && options?.abortToken === undefined) {
			return c.uploadFile(data, params)
		}

		const control = uploadControl(options)

		try {
			return await c.uploadFile(data, { ...params, managedFuture: { abortSignal: control.signal } })
		} finally {
			control.release()
		}
	},
	// A save streamed from a producing worker over `port` (@filen/shared/savePort): the upload pulls 1 MiB chunks into
	// a byte stream of its own (savePortStream), at most four asked ahead while the writer waits for requests, so no
	// transferable stream crosses (an engine this app supports has none) and memory stays a few chunks on each side.
	// Only the writer's end makes the file: its abort, a stalled port or a failed upload rejects with no new version,
	// and the writer is told whether the file was made (a presentation writer holds the deck's reads of the old file
	// until then). A failed writer aborts the upload's managed future before the stream errors, so the SDK never takes
	// the errored stream for the file's end; the writer's failure is what this rejects with. `options.size` when the
	// writer knows it up front; the rest as uploadFileBytes's.
	// `options.transferId` makes it a transfer row, as uploadFile: its byte progress goes through the page's progress
	// sink, and cancelTransfer/pauseTransfer/resumeTransfer reach it (a paused upload stops pulling; the writer waits
	// for requests, its heartbeat keeping the port open). `options.fileTurn` (with a transferId; a video export's): in the
	// desktop app the upload first takes its turn among the host's files at once, as uploadFile; an editor's save,
	// which the user waits on, takes none.
	async uploadFileFromPort(
		parentUuid: string | null,
		name: string,
		mime: string,
		port: MessagePort,
		options?: UploadOptions & { size?: number; transferId?: string; fileTurn?: boolean }
	): Promise<File> {
		const reader = savePortReader(port)
		const control = uploadControl(options)
		const size = options?.size
		const transferId = options?.transferId
		let streamFailure: { error: unknown } | undefined
		let cancelled = control.aborted
		const upload = async (managedFuture: ManagedFuture): Promise<File> => {
			const c = requireClient()
			const parent = await resolveNormalDirParent(c, parentUuid)
			const file = await c.uploadFileFromReader({
				parent,
				name,
				reader: savePortStream(reader, {
					beforeError: error => {
						streamFailure = { error }
						control.abort()
					}
				}),
				knownSize: size !== undefined && size > 0 ? size : undefined,
				...(mime ? { mime } : {}),
				...uploadTimes(options),
				...(transferId === undefined ? {} : { progress: progressTo(transferId), onNetworkState: netStateTo(transferId) }),
				managedFuture
			})

			// An SDK that finished anyway on the errored stream made a truncated file: never reported as saved.
			if (streamFailure !== undefined) {
				throw streamFailure.error
			}

			return file
		}

		try {
			const file =
				transferId === undefined
					? await upload({ abortSignal: control.signal })
					: await withTransferControls(transferId, async managedFuture => {
							const transferSignal = managedFuture.abortSignal

							cancelled = () => control.aborted() || transferSignal?.aborted === true

							const future = {
								...managedFuture,
								abortSignal:
									transferSignal === undefined ? control.signal : AbortSignal.any([control.signal, transferSignal])
							}
							const turn = options?.fileTurn === true ? takeFileTurn(transferId, future) : null
							const releaseTurn = turn === null ? null : await turn

							try {
								return await upload(future)
							} finally {
								releaseTurn?.()
								await postProgress()
							}
						})

			reader.settled(true)

			return file
		} catch (e) {
			reader.abort(cancelled() ? "cancelled" : "upload")

			throw streamFailure === undefined ? e : streamFailure.error
		} finally {
			control.release()
		}
	},
	// A file the page holds as a Blob (an edited image): the Blob crosses by reference and its stream is read here,
	// so its bytes are never copied into a buffer on either side. Options as uploadFileBytes's.
	async uploadFileFromBlob(parentUuid: string | null, blob: Blob, name: string, mime: string, options?: UploadOptions): Promise<File> {
		const c = requireClient()
		const control = uploadControl(options)

		try {
			const parent = await resolveNormalDirParent(c, parentUuid)

			return await c.uploadFileFromReader({
				parent,
				name,
				reader: blob.stream(),
				// An empty file's known size of 0 would make the SDK read into an empty buffer (see uploadFile).
				knownSize: blob.size > 0 ? blob.size : undefined,
				...(mime ? { mime } : {}),
				...uploadTimes(options),
				managedFuture: { abortSignal: control.signal }
			})
		} finally {
			control.release()
		}
	},
	// A JPEG turned or flipped without re-encoding: `file` streams from its download into the upload of `name` in
	// the directory, with only its head (up to the first scan, at most ORIENTATION_HEAD_MAX) held and its Exif
	// Orientation rewritten. Never holds the file whole. Rejects with ORIENTATION_REWRITE_UNAVAILABLE, having made no
	// file, when the head cannot be rewritten, so the caller re-encodes. Options as uploadFileBytes's.
	async rewriteJpegOrientation(
		file: AnyFile,
		orientation: Orientation,
		parentUuid: string | null,
		name: string,
		mime: string,
		options?: UploadOptions
	): Promise<File> {
		const c = requireClient()
		const control = uploadControl(options)
		const rewrite = orientationRewriteStream(head => rewriteOrientationHead(head, orientation)?.head ?? null, ORIENTATION_HEAD_MAX)

		try {
			const parent = await resolveNormalDirParent(c, parentUuid)
			const upload = c.uploadFileFromReader({
				parent,
				name,
				reader: asByteStream(rewrite.readable),
				knownSize: undefined,
				...(mime ? { mime } : {}),
				...uploadTimes(options),
				managedFuture: { abortSignal: control.signal }
			})
			// The download writes through a sink of its own, so the stream's end reaches the upload whether or not the
			// SDK closes the writer it was given.
			const forward = rewrite.writable.getWriter()
			let ended = false
			const end = async (): Promise<void> => {
				if (!ended) {
					ended = true
					await forward.close()
				}
			}
			const download = c
				.downloadFileToWriter({
					file,
					writer: new WritableStream<Uint8Array>({
						write: chunk => forward.write(chunk),
						close: end,
						abort: reason => forward.abort(reason)
					}),
					// Interactive, so it takes no file place: at a files-at-once cap the upload it feeds could otherwise
					// wait on a place this download holds.
					managedFuture: { abortSignal: control.signal, interactive: true }
				})
				.then(end)

			// Either side failing ends the other, which would otherwise wait on a stream nobody reads or writes.
			const [uploaded] = await Promise.all([upload, download]).catch((e: unknown) => {
				control.abort()
				void upload.catch(() => undefined)
				void download.catch(() => undefined)

				throw rewrite.refused() ? new Error(ORIENTATION_REWRITE_UNAVAILABLE, { cause: e }) : e
			})

			return uploaded
		} finally {
			control.release()
		}
	},
	// Whether `name` is taken in the directory. uploadFileBytes onto a taken file name makes a new
	// version of THAT file, so a caller writing a fresh file checks here first. Compared as the server
	// does (nameCollisionKey): findItemInDir matches exact names only, so "Report.docx" would miss
	// "report.docx" and the upload would version it.
	async nameExistsInDirectory(parentUuid: string | null, name: string): Promise<boolean> {
		const c = requireClient()
		const parent = await resolveNormalDirParent(c, parentUuid)
		const { dirs, files } = await c.listDir(parent)
		const wanted = nameCollisionKey(name)

		cacheDirs(dirs)

		return [...dirs, ...files].some(item => item.meta.type === "decoded" && nameCollisionKey(item.meta.data.name) === wanted)
	},
	// ── Download ───────────────────────────────────────────────────────────────
	// The reverse of uploadFile: the WritableStream SINK arrives via Comlink.transfer (a transferable
	// stream, moved once — the decrypted bytes stream through it and are pulled on the main side, never
	// crossing Comlink as a buffer), and progress goes to the page's one sink (same as upload — wasm needs
	// a plain preserved callable, not a proxy object). managedFuture.abortSignal IS accepted at
	// runtime — same as uploadFile now — so cancelTransfer is a real cancel.
	async downloadFileToWriter(file: AnyFile, transferId: string, writer: WritableStream<Uint8Array>): Promise<void> {
		const c = requireClient()

		await withTransferControls(transferId, async managedFuture => {
			try {
				await c.downloadFileToWriter({
					file,
					writer,
					progress: progressTo(transferId),
					onNetworkState: netStateTo(transferId),
					managedFuture
				})
			} finally {
				await postProgress()
			}
		})
	},
	// A directory/multi-select zip: the SDK does its own recursion + zip framing in this ONE call, so
	// there is still exactly one worker op for the whole batch. Everything else mirrors
	// downloadFileToWriter exactly, so cancelTransfer/pauseTransfer/resumeTransfer reach a zip transfer by
	// its transferId with no changes of their own. Positional args, not an options object (downloadItemsToZip's own
	// wasm signature, unlike downloadFileToWriter's single-object DownloadFileStreamParams); progress
	// is still a plain-fn-wrapped proxy — a raw proxy object is serde-rejected. Its retry states (the trailing
	// onNetworkState) ride the page's one progress sink, as a file download's do.
	async downloadItemsToZip(
		items: AnyItemWithContext[],
		transferId: string,
		writer: WritableStream<Uint8Array>,
		onProgress: (bytesWritten: bigint, totalBytes: bigint, itemsProcessed: bigint, totalItems: bigint) => void
	): Promise<void> {
		const c = requireClient()

		await withTransferControls(transferId, async managedFuture => {
			const { progress, finish } = throttledProgress(onProgress)

			try {
				await c.downloadItemsToZip(items, writer, progress, managedFuture, netStateTo(transferId))
			} finally {
				finish()
				// Its last retry state lands before it settles, as a file download's does.
				await postProgress()
			}
		})
	},
	// One file of the archive reader `readerId` holds into the transferred sink, a transfer of its own like
	// downloadFileToWriter (cancel and pause by its id). With the reader's index held only the entry is read (and,
	// for a solid block's, what the block stores before it). Resolves with whether its checksum matched.
	downloadReaderEntry(
		readerId: string,
		transferId: string,
		params: EntryJobParams,
		writer: WritableStream<Uint8Array>,
		onUpdate: (progress: EntryProgress) => void
	): Promise<boolean> {
		return withTransferControls(transferId, async managedFuture =>
			settleEntryReport(await archiveReaders.download(readerId, params.entry, writer, params.maxSolidSkip, onUpdate, managedFuture))
		)
	},
	// The page's one progress sink (see postProgress), registered once before its first transfer.
	setProgressSink(sink: (bytesById: Record<string, number>, statesById: Record<string, TransferRetryState | null>) => unknown): void {
		progressSink = sink
	},
	// Whether the page has a network interface (lib/sdk/sdkNetwork.ts).
	setNetworkOnline(online: boolean): void {
		setSdkNetworkOnline(online)
	},
	// ── Transfer control ─────────────────────────────────────────────────────
	// A directory upload's run or a drive job (copy, compress, extract): one stop and pause for all of its calls,
	// opened before the first of them so one made meanwhile holds. releaseJob frees it once the run or job ended.
	openTransferRun(runId: string): void {
		jobControls(runId)
	},
	// By upload/download transfer id, upload run id or drive job id; each is a no-op once that transfer has
	// settled or the job or run is released. Pause stops bytes/progress without erroring the call.
	cancelTransfer(id: string): void {
		transferControls.get(id)?.abort.abort(cancelledError("cancelled"))
	},
	pauseTransfer(id: string): void {
		transferControls.get(id)?.pause.pause()
		forwardTurnPause(id, true)
	},
	resumeTransfer(id: string): void {
		transferControls.get(id)?.pause.resume()
		forwardTurnPause(id, false)
	},
	// ── Copy ─────────────────────────────────────────────────────────────────
	// The SDK owns the whole job (scan, concurrency, retries, share/link propagation) and resolves with
	// its report whether the copy completed, was cancelled or failed; it rejects only when it refuses an
	// item or a name before starting, or ignores a cancel for its grace period.
	async copyItems(
		jobId: string,
		items: AnyItemWithContext[],
		destinationUuid: string | null,
		maxBytes: number | undefined,
		onEvent: (event: CopyJobEvent) => void | Promise<void>
	): Promise<CopyReportDTO> {
		const c = requireClient()
		// Before the destination lookup, which can go to the network: a stop or pause sent meanwhile finds
		// the job.
		const controls = jobControls(jobId)
		const destination = await resolveNormalDirParent(c, destinationUuid)

		return runOrderedJob(
			controls,
			onEvent,
			async (deliver, managedFuture) =>
				copyReportToDTO(
					await c.copyItems({
						items,
						destination,
						...(maxBytes !== undefined ? { maxBytes } : {}),
						...copyCallbacks(deliver),
						managedFuture
					})
				),
			"copy"
		)
	},
	// Retrying a report's failures: each entry already carries its own destination directory.
	copyItemsTo(
		jobId: string,
		entries: CopyEntry[],
		maxBytes: number | undefined,
		onEvent: (event: CopyJobEvent) => void | Promise<void>
	): Promise<CopyReportDTO> {
		const c = requireClient()

		return runOrderedJob(
			jobControls(jobId),
			onEvent,
			async (deliver, managedFuture) =>
				copyReportToDTO(
					await c.copyItemsTo({
						entries,
						...(maxBytes !== undefined ? { maxBytes } : {}),
						...copyCallbacks(deliver),
						managedFuture
					})
				),
			"copy"
		)
	},
	// ── Archives ─────────────────────────────────────────────────────────────
	// Like a copy, each job resolves with its report however it ended. The password is always the second
	// argument, never "" (archivePassword). One archive job runs per page; later ones wait in the phase
	// "waitingForWorker", holding their controls.
	async compressItems(
		jobId: string,
		params: CompressJobParams,
		password: string | undefined,
		onEvent: (event: CompressJobEvent) => void | Promise<void>
	): Promise<CompressReportDTO> {
		const c = requireClient()
		// Before the destination lookup, as for a copy.
		const controls = jobControls(jobId)
		const destination = await resolveNormalDirParent(c, params.destinationUuid)

		return runOrderedJob(
			controls,
			onEvent,
			async (deliver, managedFuture) => {
				const capper = createEventCapper(COMPRESS_EVENT_CAPS)
				const report = await c.compressItems(
					{
						items: params.items,
						destination,
						name: params.name,
						format: params.format,
						...(params.maxBytes !== undefined ? { maxBytes: params.maxBytes } : {}),
						...(params.dispose !== undefined ? { dispose: params.dispose } : {}),
						onUpdate: update => {
							deliver({ type: "update", update: slimCompressUpdate(update, capper) })
						},
						onArchiveCreated: archive => {
							deliver({ type: "archiveCreated", archive })
						},
						managedFuture
					},
					archivePassword(password)
				)

				return compressReportToDTO(report)
			},
			"compress"
		)
	},
	async extractArchive(
		jobId: string,
		params: ExtractJobParams,
		password: string | undefined,
		onEvent: (event: ExtractJobEvent) => void | Promise<void>
	): Promise<ExtractReportDTO> {
		const c = requireClient()
		const controls = jobControls(jobId)
		const destination = await resolveNormalDirParent(c, params.destinationUuid)

		return runOrderedJob(
			controls,
			onEvent,
			async (deliver, managedFuture) =>
				extractReportToDTO(
					await c.extractArchive(
						{
							archive: params.archive,
							destination,
							root: params.root,
							...extractJobOptions(params.maxBytes, params.skipMacMetadata, deliver),
							...(params.dispose !== undefined ? { dispose: params.dispose } : {}),
							managedFuture
						},
						archivePassword(password)
					)
				),
			"extract"
		)
	},
	// Some entries (a listing's selection, or a failed extract's retry), each landing at its path less
	// `base`. The archive is never removed afterwards.
	async extractArchiveEntries(
		jobId: string,
		params: ExtractEntriesJobParams,
		password: string | undefined,
		onEvent: (event: ExtractJobEvent) => void | Promise<void>
	): Promise<ExtractReportDTO> {
		const c = requireClient()
		const controls = jobControls(jobId)
		const destination = "dir" in params.destination ? params.destination.dir : await resolveNormalDirParent(c, params.destination.uuid)

		return runOrderedJob(
			controls,
			onEvent,
			async (deliver, managedFuture) =>
				extractReportToDTO(
					await c.extractArchiveEntries(
						{
							archive: params.archive,
							entries: params.entries,
							base: params.base,
							destination,
							root: params.root,
							...extractJobOptions(params.maxBytes, params.skipMacMetadata, deliver),
							managedFuture
						},
						archivePassword(password)
					)
				),
			"extract"
		)
	},
	// The archive reader `readerId` lists its archive: from the index it holds (a zip's, 7z's or RAR's), else read
	// through (a tar's, a single compressed file's). Opening the reader, on its first call, reads the index; that and
	// a read-through take the page's archive slot as an extract does. `jobId` works with cancel, pause and releaseJob.
	listArchiveReader(
		readerId: string,
		jobId: string,
		params: ListJobParams,
		onEvent: (event: ListJobEvent) => void | Promise<void>
	): Promise<ListReportDTO> {
		return runOrderedJob(
			jobControls(jobId),
			onEvent,
			async (deliver, managedFuture) => {
				const batcher = params.deliverEntries
					? createListBatcher(
							batch => {
								deliver({ type: "entries", batch })
							},
							undefined,
							() => {
								const format = archiveReaders.format(readerId)

								return format?.type === "tar" && format.codec === undefined
							}
						)
					: null

				try {
					const report = listReportToDTO(
						await archiveReaders.list(
							readerId,
							// Only packs: past a 16 MiB backlog of entries this has not returned from, the SDK drops the rest.
							batcher === null
								? null
								: entries => {
										batcher.push(entries)
									},
							update => {
								// The SDK sends a batch before the update that counts it; the buffered ones go first.
								batcher?.flush()
								deliver({ type: "update", update })
							},
							managedFuture
						)
					)

					return params.keepReportEntries ? report : { ...report, entries: [] }
				} finally {
					batcher?.flush()
				}
			},
			"list"
		)
	},
	// The caller's job is over: none of its calls runs again.
	releaseJob(jobId: string): void {
		const controls = transferControls.get(jobId)

		if (controls !== undefined) {
			transferControls.delete(jobId)
			controls.pause.free()
		}
	},
	// Fixed at the client's construction (JsClientConfig.archiveCodecMemBudget).
	archiveCodecMemBudget(): number {
		return Number(requireClient().archiveCodecMemBudget())
	},
	// One pass over the SDK's synchronous helpers for every format a dialog shows.
	archiveFormatInfo(formats: CompressFormat[]): ArchiveFormatInfo[] {
		const budget = requireClient().archiveCodecMemBudget()

		return formats.map(format => {
			let encoderMemory: number | null

			try {
				encoderMemory = Number(archiveEncoderMemory(format))
			} catch {
				encoderMemory = null
			}

			return {
				extension: archiveExtension(format),
				levels: archiveFormatLevels(format) ?? null,
				maxLevel: archiveMaxLevel(format, budget) ?? null,
				encoderMemory
			}
		})
	},
	archiveNameInfo(names: string[]): ArchiveNameInfo[] {
		return names.map(name => ({ format: archiveFormatOfName(name) ?? null, defaultName: archiveDefaultName(name) }))
	},
	// Why the SDK would refuse each name as an item's (null: it takes it), so a form can say so before submit.
	itemNameErrors(names: string[]): (EntryNameErrorKindJS | null)[] {
		return names.map(name => {
			try {
				parseName(name)

				return null
			} catch (e) {
				if (!(e instanceof EntryNameErrorJS)) {
					throw e
				}

				const kind = e.kind()

				e.free()

				return kind
			}
		})
	},
	// The name each picked or dropped entry uploads under (@filen/shared resolveUploadName): one call for a whole pick.
	uploadNames(names: string[]): UploadName[] {
		return names.map(name => resolveUploadName(name, SDK_NAME_RULES))
	},
	// ── Preview ──────────────────────────────────────────────────────────────
	// Whole-buffer fetch for the preview overlay (image/pdf/docx/text/code/markdown — never the
	// streamed media path). Streamed through readFileRange into a JS buffer rather than downloadFile,
	// whose whole-file Vec would permanently grow the SDK's shared wasm heap (capped at 1 GiB) by the
	// file size; the buffer crosses back to the caller via Comlink.transfer (never structured-cloned). Previews are ephemeral reads, not transfers — no
	// transfers-store row — so this gets its own previewAborts registry rather than reusing
	// transferControls (no pause concept for a one-shot buffered fetch either). `interactive`: true for a read the
	// user waits on (a preview, a thumbnail, app data), false for an export (Download as), which queues like a download.
	async downloadFileBytes(file: AnyFile, previewToken: string, interactive: boolean): Promise<Uint8Array> {
		const c = requireClient()
		const controller = new AbortController()
		const progress: PreviewProgress = { received: 0, total: Number(file.size) }
		registerPreviewAbort(previewToken, controller)
		previewProgress.set(previewToken, progress)
		try {
			const bytes = await readFileRange(c, file, 0, progress.total, controller.signal, interactive, progress)
			return Comlink.transfer(bytes, [bytes.buffer])
		} finally {
			previewAborts.delete(previewToken)
			previewProgress.delete(previewToken)
		}
	},
	// Bytes [start, end) of a file for a preview's own look at it (an image's header before editing), transferred
	// back like downloadFileBytes and cancelled through the same token.
	async readFileBytesRange(file: AnyFile, start: number, end: number, previewToken: string): Promise<Uint8Array> {
		const c = requireClient()
		const controller = new AbortController()
		registerPreviewAbort(previewToken, controller)
		try {
			const bytes = await readFileRange(c, file, start, end, controller.signal, true)
			return Comlink.transfer(bytes, [bytes.buffer])
		} finally {
			if (previewAborts.get(previewToken) === controller) {
				previewAborts.delete(previewToken)
			}
		}
	},
	// Aborts an in-flight preview download by its token, or the one about to register under it; a no-op
	// once the download has settled. Mirrors cancelTransfer.
	cancelPreviewDownload(previewToken: string): void {
		abortPreview(previewToken)
	},
	// cancelPreviewDownload for a caller that would rather finish a download already past `maxFraction`
	// of its bytes than throw them away (a thumbnail whose cell scrolled off: its result is cached for
	// the next visit).
	cancelPreviewDownloadIfEarly(previewToken: string, maxFraction: number): void {
		const progress = previewProgress.get(previewToken)

		if (progress !== undefined && progress.received >= progress.total * maxFraction) {
			return
		}

		abortPreview(previewToken)
	},
	// cancelPreviewDownload for a read that is within `blocksLeft` of the end of its current budget,
	// which finishes instead (a probe whose record is a block away).
	cancelPreviewDownloadUnlessFinishing(previewToken: string, blocksLeft: number): void {
		const progress = previewProgress.get(previewToken)

		if (progress !== undefined && progress.total - progress.received <= blocksLeft) {
			return
		}

		abortPreview(previewToken)
	},
	// A camera RAW's preview: the JPEG embedded in the container, extracted by the SDK from the ranges
	// it needs (never a whole-file download into JS, never a RAW decode). Cancelled by the same token.
	fetchRawPreview(file: AnyFile, previewToken: string): Promise<RawPreviewResult> {
		const c = requireClient()
		return writeRawPreview(previewToken, params => c.writeEmbeddedPreview({ file, ...params }))
	},
	// ── Rename ───────────────────────────────────────────────────────────────
	// Held-item ops throughout this section take the caller's already-fetched DriveItem.data
	// directly (Dir & ExtraData & {decryptedMeta} / File & ExtraData & {decryptedMeta}) — no uuid
	// re-resolve. That shape is a structural superset of the plain Dir/File these ops declare, so it
	// passes through with no adapter (see driveItem.test.ts's assignability check); the wasm
	// serde layer has no deny_unknown_fields, so the extra own fields cross the boundary as harmless
	// JSON.
	async renameDirectory(dir: Dir, name: string): Promise<Dir> {
		const c = requireClient()
		const renamed = await c.updateDirMetadata(dir, { name })
		cacheDirs([renamed])
		return renamed
	},
	async renameFile(file: File, name: string): Promise<File> {
		const c = requireClient()
		return c.updateFileMetadata(await ownedFile(c, file), { name })
	},
	// ── Move ─────────────────────────────────────────────────────────────────
	async moveDirectory(dir: Dir, newParentUuid: string | null): Promise<Dir> {
		const c = requireClient()
		const parent = await resolveNormalDirParent(c, newParentUuid)
		const moved = await c.moveDir(dir, parent)
		cacheDirs([moved])
		return moved
	},
	async moveFile(file: File, newParentUuid: string | null): Promise<File> {
		const c = requireClient()
		const [own, parent] = await Promise.all([ownedFile(c, file), resolveNormalDirParent(c, newParentUuid)])
		return c.moveFile(own, parent)
	},
	// ── Trash / restore (uuid preserved both ways) ──────────────────────────────
	async trashDirectory(dir: Dir): Promise<Dir> {
		const c = requireClient()
		const trashed = await c.trashDir(dir)
		cacheDirs([trashed])
		return trashed
	},
	async trashFile(file: File): Promise<File> {
		const c = requireClient()
		return c.trashFile(await ownedFile(c, file))
	},
	async restoreDirectory(dir: Dir): Promise<Dir> {
		const c = requireClient()
		const restored = await c.restoreDir(dir)
		cacheDirs([restored])
		return restored
	},
	async restoreFile(file: File): Promise<File> {
		const c = requireClient()
		return c.restoreFile(await ownedFile(c, file, true))
	},
	// ── Permanent delete ─────────────────────────────────────────────────────
	async deleteDirectoryPermanently(dir: Dir): Promise<void> {
		const c = requireClient()
		await c.deleteDirPermanently(dir)
		// The only worker-side cache upkeep a void-returning delete can do: nothing comes back to feed
		// cacheDirs, but the uuid itself is still right here, so drop it — otherwise a later cache-first
		// read (createDirectory/moveDirectory's parent resolve, a breadcrumb name lookup) could keep
		// resolving a directory the backend has already destroyed.
		evictDirs([dir.uuid])
	},
	deleteFilePermanently(file: File): Promise<void> {
		// Files are never cached (features/drive/lib/cache.ts only tracks directories), so there is nothing to
		// evict here.
		return requireClient().deleteFilePermanently(file)
	},
	// No uuid list comes back from the backend, so — unlike deleteDirectoryPermanently — there is
	// nothing specific this could evict; a blanket clearDirectoryCache() would also drop every
	// still-valid directory's cache entry, a worse trade than leaving them be.
	emptyTrash(): Promise<void> {
		return requireClient().emptyTrash()
	},
	// ── Favorite / color ─────────────────────────────────────────────────────
	async setFavorited(item: Dir | File, favorited: boolean): Promise<NonRootNormalItemTagged> {
		const c = requireClient()
		const result = await c.setFavorite("chunks" in item ? await ownedFile(c, item) : item, favorited)
		if (result.type === "dir") {
			cacheDirs([result])
		}
		return result
	},
	async setDirectoryColor(dir: Dir, color: DirColor): Promise<Dir> {
		const c = requireClient()
		const colored = await c.setDirColor(dir, color)
		cacheDirs([colored])
		return colored
	},
	// ── File versions ────────────────────────────────────────────────────────
	async listFileVersionsOp(file: File): Promise<FileVersion[]> {
		const c = requireClient()
		return c.listFileVersions(await ownedFile(c, file))
	},
	// Rotates the file's uuid (a content change, like an upload) — the caller patches its cached
	// listing like a move (drop the old uuid, insert this result), not a plain in-place update.
	async restoreFileVersionOp(file: File, version: FileVersion): Promise<File> {
		const c = requireClient()
		return c.restoreFileVersion(await ownedFile(c, file), version)
	},
	deleteFileVersionOp(version: FileVersion): Promise<void> {
		return requireClient().deleteFileVersion(version)
	},
	// ── Item info (info panel) ───────────────────────────────────────────────
	// The info panel's Location read. No directory size here: the panel reads the listing's dirSize
	// query entry instead (queries/drive.ts), so a size a row already resolved costs no second
	// getDirSize. getItemPath walks the item's ancestor chain by uuid and can reject — a trashed
	// item's original parent directory (its uuid is still carried by the trashed item's meta) may
	// since have been permanently deleted — so a failed walk resolves to a null path rather than
	// failing the read. A pseudo-parent sentinel (trash/recents/favorites/links) has no chain to walk
	// at all, and getItemPath doesn't reject cleanly on one — it stalls — so PSEUDO_PARENTS
	// short-circuits to a null path before getItemPath is ever called. The caller (info-dialog) omits
	// the Location row when the path is null.
	async getItemInfo(item: Dir | File): Promise<ItemInfoResult> {
		const c = requireClient()
		const pathResult = PSEUDO_PARENTS.has(item.parent) ? null : await cachedItemPath(c, item).catch(() => null)
		return { path: pathResult?.path ?? null, ancestors: pathResult?.ancestors ?? [] }
	},
	// Rejecting sibling of getItemInfo, for callers whose entire answer is the ancestor CHAIN (the
	// reveal action, features/drive/lib/reveal.ts). Deliberately NOT getItemInfo: that op swallows a
	// failed walk into an empty chain so the panel's other rows can still render — wrong for a caller
	// whose navigation must not proceed when the walk fails. So this one REJECTS on failure. A
	// pseudo-parent sentinel has no chain and makes getItemPath stall rather than reject (see
	// getItemInfo's own note), so it throws before the call instead of hanging the caller.
	getItemPath(item: Dir | File): Promise<GetItemPathResult> {
		if (PSEUDO_PARENTS.has(item.parent)) {
			throw new Error(`item has no navigable ancestry: ${item.uuid}`)
		}
		return cachedItemPath(requireClient(), item)
	},
	// Size-only aggregate (bytes + child file/dir counts) for ONE directory, with no path walk, so the
	// size-sort bridge can prefetch a whole listing's directories cheaply; the info panel reads the
	// same query entry (queries/drive.ts's directorySizeQueryOptions). `dir` is the AnyDirWithContext the
	// caller builds via item.ts's toAnyDirWithContext, so an owned directory and a shared one both
	// dispatch correctly. No abort param: the wasm getDirSize carries none — a superseded
	// computation on rapid navigation is left to settle unused.
	getDirSize(dir: AnyDirWithContext): Promise<DirSizeResponse> {
		return requireClient().getDirSize(dir)
	},
	// ── Public links ─────────────────────────────────────────────────────────
	getDirectoryLinkStatus(dir: Dir): Promise<DirPublicLinkRW | undefined> {
		return requireClient().getDirLinkStatus(dir)
	},
	async getFileLinkStatus(file: File): Promise<FilePublicLink | undefined> {
		const c = requireClient()
		return c.getFileLinkStatus(await ownedFile(c, file))
	},
	// Two phases, both Comlink proxies throttled worker-side: the listing's bytes, then the items linked
	// ((0, total) once the listing is in, then after each). finish() posts the last of each before returning.
	async createDirectoryLink(
		dir: Dir,
		onProgress: (downloadedBytes: number, totalBytes: number | undefined) => void,
		onItems: (linkedItems: number, totalItems: number) => void
	): Promise<DirPublicLinkRW> {
		const bytes = throttledProgress(onProgress)
		const items = throttledProgress(onItems)

		try {
			return await requireClient().publicLinkDir(
				dir,
				(downloadedBytes, totalBytes) => {
					bytes.progress(downloadedBytes, totalBytes)
				},
				(linkedItems, totalItems) => {
					items.progress(linkedItems, totalItems)
				}
			)
		} finally {
			bytes.finish()
			items.finish()
		}
	},
	async createFileLink(file: File): Promise<FilePublicLink> {
		const c = requireClient()
		return c.publicLinkFile(await ownedFile(c, file))
	},
	updateDirectoryLink(dir: Dir, link: DirPublicLinkRW): Promise<DirPublicLinkRW> {
		return requireClient().updateDirLink(dir, link)
	},
	async updateFileLink(file: File, link: FilePublicLink): Promise<FilePublicLink> {
		const c = requireClient()
		return c.updateFileLink(await ownedFile(c, file), link)
	},
	// Asymmetric args (verified against the installed .d.ts): removing a Dir link only needs the dir
	// itself, but removing a File link also needs the live link object.
	removeDirectoryLink(dir: Dir): Promise<void> {
		return requireClient().removeDirLink(dir)
	},
	async removeFileLink(file: File, link: FilePublicLink): Promise<void> {
		const c = requireClient()
		await c.removeFileLink(await ownedFile(c, file), link)
	},
	// ── Public-link viewer (UNAUTHENTICATED) ─────────────────────────────────
	// The anon-capable surface behind the /f/ /d/ routes, which must work with NO session. Every method
	// routes through withLinkedUnauth (getUnauthed() for a signed-in visitor, else a throwaway
	// UnauthClient) — NONE touch requireClient, so a logged-out tab reaches them. Chat embeds resolve
	// pasted links through the same two metadata lookups. `password` is passed through for a protected
	// file link (the dir side verifies a password by re-listing with the password set on its own
	// DirPublicLink).
	getLinkedFileAnon(linkUuid: string, fileKey: string, password?: string): Promise<LinkedFile> {
		return withLinkedUnauth(unauth => unauth.getLinkedFile(linkUuid, fileKey, password ?? null))
	},
	getDirPublicLinkInfoAnon(linkUuid: string, linkKey: string): Promise<DirPublicInfo> {
		return withLinkedUnauth(unauth => unauth.getDirPublicLinkInfo(linkUuid, linkKey))
	},
	// The callback the wasm listing wants is a plain progress reporter (download of the encrypted
	// listing itself); the viewer needs no progress here, so a no-op is passed — the method resolves
	// with the decrypted dirs+files in one shot.
	// A directory the link's held listing (a search's or a slideshow's) covers is read from it, with no request: a link's listing is a static
	// snapshot (no socket reaches it), so that snapshot serves every directory it covers until the page leaves the link
	// (searchLinkedClose); a reload reads the link afresh.
	listLinkedDirAnon(dir: AnyLinkedDir, link: DirPublicLink): Promise<LinkedDirsAndFiles> {
		const held = linkedSearch.children(dir, link)

		if (held !== null) {
			return Promise.resolve(held)
		}

		return withLinkedUnauth(unauth =>
			unauth.listLinkedDir(dir, link, () => {
				// no progress surface for a listing
			})
		)
	},
	// A slideshow's "include subdirectories" list of a public directory link: every dir, only slideable files. Read
	// from the link's held listing (linkedSearch), opened here when nothing held covers the directory, so one listing
	// serves the slideshow, the search, the subdirectories' listings and the subtitles beside a video.
	async listSlideshowLinked(dir: AnyLinkedDir, link: DirPublicLink): Promise<LinkedDirsAndFiles> {
		const closes = linkedSearch.closeCount()

		// A search's listing of the link under way may cover `dir`: never superseded by one of `dir` alone.
		await linkedSearch.settle(link)

		// The page left the link meanwhile: nothing is held for it, nor downloaded.
		if (linkedSearch.closeCount() !== closes) {
			return { dirs: [], files: [] }
		}

		await linkedSearch.open(dir, link, () => undefined)

		const held = linkedSearch.subtree(dir, link)

		if (held === null && linkedSearch.closeCount() !== closes) {
			return { dirs: [], files: [] }
		}

		// Superseded meanwhile by another directory's search: listed for this alone.
		const result = held ?? (await withLinkedUnauth(unauth => unauth.listLinkedDirRecursive(dir, link, () => undefined)))

		return {
			dirs: result.dirs,
			files: orderSlideshowFiles(
				result.dirs.map(entry => entry.inner),
				result.files,
				NO_HIDING,
				isSlideable
			)
		}
	},
	// The search of a public directory link (workers/linkedSearch.ts): open lists `dir`'s subtree once and holds it, its
	// download reported through `onProgress` (the page's Comlink.proxy, released once the listing is in); range reads a
	// window of a query's matches; close frees the listing (the page leaving the link).
	async searchLinkedOpen(
		dir: AnyLinkedDir,
		link: DirPublicLink,
		onProgress: (downloadedBytes: number, totalBytes: number | null) => void
	): Promise<void> {
		const report = throttle((downloadedBytes: number, totalBytes: number | undefined) => {
			try {
				onProgress(downloadedBytes, totalBytes ?? null)
			} catch (e) {
				log.warn("linked-search", "progress report failed", e)
			}
		}, PROGRESS_THROTTLE_MS)

		try {
			await linkedSearch.open(dir, link, (downloadedBytes, totalBytes) => {
				report(downloadedBytes, totalBytes)
			})
		} finally {
			report.flush()
			;(onProgress as Partial<Comlink.ProxyMethods>)[Comlink.releaseProxy]?.()
		}
	},
	searchLinkedRange(request: LinkedSearchRequest): LinkedSearchRange {
		return linkedSearch.range(request)
	},
	searchLinkedClose(): void {
		linkedSearch.close()
	},
	getLinkedDirSizeAnon(dir: AnyLinkedDirWithContext): Promise<DirSizeResponse> {
		return withLinkedUnauth(unauth => unauth.getDirSize(dir))
	},
	// Whole-buffer fetch for the unauth preview overlay's documents and images — the anon mirror of
	// downloadFileBytes above, same previewAborts registry keyed by the same token so
	// cancelPreviewDownload reaches it unchanged. Video and audio never come here: they stream through
	// openLinkedRangePortAnon (the service worker's route or MediaSource). `interactive` as downloadFileBytes's.
	async downloadLinkedFileBytesAnon(file: AnyFile, previewToken: string, interactive: boolean): Promise<Uint8Array> {
		return withLinkedUnauth(async unauth => {
			const controller = new AbortController()
			const progress: PreviewProgress = { received: 0, total: Number(file.size) }
			registerPreviewAbort(previewToken, controller)
			previewProgress.set(previewToken, progress)
			try {
				const bytes = await readRemoteRange(unauth, file, 0, progress.total, controller.signal, interactive, progress)
				return Comlink.transfer(bytes, [bytes.buffer])
			} finally {
				previewAborts.delete(previewToken)
				previewProgress.delete(previewToken)
			}
		})
	},
	// The anon mirror of readFileBytesRange: bytes [start, end) of a linked file, cancelled through the same token.
	async readLinkedFileBytesRangeAnon(file: AnyFile, start: number, end: number, previewToken: string): Promise<Uint8Array> {
		return withLinkedUnauth(async unauth => {
			const controller = new AbortController()
			registerPreviewAbort(previewToken, controller)
			try {
				const bytes = await readRemoteRange(unauth, file, start, end, controller.signal, true)
				return Comlink.transfer(bytes, [bytes.buffer])
			} finally {
				if (previewAborts.get(previewToken) === controller) {
					previewAborts.delete(previewToken)
				}
			}
		})
	},
	// The anon mirror of readVideoProbe below: one tier of a linked video's probe, for the public-link
	// preview's playback ladder.
	async readLinkedVideoProbeAnon(file: AnyFile, tier: ProbeTier, previewToken: string): Promise<VideoProbe | null> {
		return withLinkedUnauth(unauth => probeWith(readRemoteRange, unauth, file, tier, previewToken))
	},
	// The anon mirror of openRangePort below: serves a linked file's ranges to the remux worker, so a
	// logged-out visitor streams media through MediaSource (the service worker's bundle has no
	// UnauthClient). Served as a linkedFile origin: its client handle lives as long as the port, freed once it shut down.
	openLinkedRangePortAnon(port: MessagePort, file: AnyFile, previewToken: string): void {
		serveOriginRangePort(port, { kind: "linkedFile", file }, previewToken)
	},
	// The anon mirror of openSyncRange below, for a PDF behind a public link: the client handle lives as long as the
	// bridge and is freed once it has shut down.
	openLinkedSyncRangeAnon(buffer: SharedArrayBuffer, port: MessagePort, file: AnyFile, previewToken: string, readerLock: string): void {
		serveOriginSyncRange(buffer, port, { kind: "linkedFile", file }, previewToken, readerLock)
	},

	// The anon mirror of fetchRawPreview above, for a RAW behind a public link.
	fetchLinkedRawPreviewAnon(file: AnyFile, previewToken: string): Promise<RawPreviewResult> {
		return withLinkedUnauth(unauth => writeRawPreview(previewToken, params => unauth.writeEmbeddedPreview({ file, ...params })))
	},
	// Persists a public link's thumbnail, already sealed by the page under its tab's key, in that tab's own directory
	// (publicLinks/lib/thumbCache.ts), never the drive's store. A name that is no tab's is refused.
	async storeLinkedThumbnail(tab: string, uuid: string, sealed: Uint8Array): Promise<void> {
		if (!isLinkThumbTab(tab)) {
			throw new Error("not a public link thumbnail directory")
		}

		const sweeper = linkThumbSweeper(tab)

		sweeper.arm()
		sweeper.noteWrites(1)
		await writeStoreEntry(linkThumbStore(tab), uuid, sealed)
	},
	// Anon single-file save — the streaming mirror of downloadFileToWriter, same transferId convention
	// so cancelTransfer/pauseTransfer/resumeTransfer reach an anon transfer with no changes of their own. The WritableStream sink arrives via Comlink.transfer;
	// progress is a plain-fn-wrapped proxy (a raw proxy is serde-rejected — same as the authed path).
	async downloadLinkedFileToWriterAnon(
		file: AnyFile,
		transferId: string,
		writer: WritableStream<Uint8Array>,
		onProgress: (bytes: bigint) => void
	): Promise<void> {
		await withLinkedUnauth(async unauth => {
			await withTransferControls(transferId, async managedFuture => {
				const { progress, finish } = throttledProgress(onProgress)

				try {
					await unauth.downloadFileToWriter({ file, writer, progress, managedFuture })
				} finally {
					finish()
				}
			})
		})
	},
	// Anon directory zip — the SDK recurses + frames the zip in this one call. Mirrors
	// downloadItemsToZip's plumbing, but takes a linked directory (dir + its DirPublicLink) rather than
	// an AnyItemWithContext list, and the wasm signature makes managed_future a required 4th positional arg.
	async downloadLinkedDirToZipAnon(
		dir: AnyLinkedDirWithContext,
		transferId: string,
		writer: WritableStream<Uint8Array>,
		onProgress: (bytesWritten: bigint, totalBytes: bigint, itemsProcessed: bigint, totalItems: bigint) => void
	): Promise<void> {
		await withLinkedUnauth(async unauth => {
			await withTransferControls(transferId, async managedFuture => {
				const { progress, finish } = throttledProgress(onProgress)

				try {
					await unauth.downloadLinkedDirToZip(dir, writer, progress, managedFuture)
				} finally {
					finish()
				}
			})
		})
	},
	// A selection of one linked level's files and subdirectories as one zip, the same plumbing as
	// downloadLinkedDirToZipAnon. `link` carries the password the listing was unlocked with.
	async downloadLinkedItemsToZipAnon(
		items: NonRootLinkedItem[],
		link: DirPublicLink,
		transferId: string,
		writer: WritableStream<Uint8Array>,
		onProgress: (bytesWritten: bigint, totalBytes: bigint, itemsProcessed: bigint, totalItems: bigint) => void
	): Promise<void> {
		await withLinkedUnauth(async unauth => {
			await withTransferControls(transferId, async managedFuture => {
				const { progress, finish } = throttledProgress(onProgress)

				try {
					await unauth.downloadLinkedItemsToZip(items, link, writer, progress, managedFuture)
				} finally {
					finish()
				}
			})
		})
	},
	// Breadcrumb primitive: a splat route carries the full ancestor-uuid path in the URL already (see
	// features/drive/lib/navigate.ts), so this only resolves one crumb's DISPLAY NAME — no getItemPath
	// walk. A walk would save nothing on a cold deep link: getItemPath fetches every ancestor with its own
	// v3/dir, one after another, where these per-crumb lookups issue the same requests in parallel.
	// Reached only when no cached listing on the main thread held the name
	// (queries/drive.ts's fetchDirectoryName). Without `hint` the uuid is an owned directory and
	// resolves cache-first through resolveOwnedDir; with it, through the same share-context walk the
	// shared listing uses, which a click-through has already seeded and a cold deep link shares with
	// the listing's own walk.
	async resolveDirectoryName(uuid: string, hint?: SharedPathHint): Promise<string | null> {
		const c = requireClient()

		return await lookupDirectoryName(
			{
				getCachedName,
				isNameUnverified,
				lookupOwnedName: async ownedUuid => {
					if (isNameUnverified(ownedUuid)) {
						await readOwnedDir(c, ownedUuid)
						markNameVerified(ownedUuid)
					} else {
						await resolveOwnedDir(c, ownedUuid)
					}

					return getCachedName(ownedUuid)
				},
				resolveSharedContext: (sharedHint, sharedUuid) =>
					resolveSharedDirContext(sharedPathDeps(c, sharedHint.variant), sharedUuid, sharedHint.path)
			},
			uuid,
			hint
		)
	},
	// What a My Drive route's chain names (features/drive/lib/directoryRoute.ts), from the dir cache first: the chain's
	// own directories are the lookups the breadcrumb's names make, so a deep link's check shares them, and above the chain
	// only the cache is read. A chain the cache holds is the answer; any other verdict (trashed, gone, moved) is asked of
	// the server before it is given, as the cache can be out of date (a directory trashed or restored elsewhere leaves
	// the ones below it cached as they were). `fresh` asks the server at once: it refused the directory's listing.
	async resolveDirectoryRoute(path: string[], fresh: boolean): Promise<DirectoryRouteState> {
		const c = requireClient()
		const rootUuid = c.root().uuid

		if (!fresh) {
			const cached = await resolveDirectoryRoute(path, rootUuid, {
				lookup: uuid => resolveOwnedDir(c, uuid),
				above: uuid => Promise.resolve(getCachedDir(uuid))
			})

			if (cached.kind === "ok") {
				return cached
			}
		}

		const fetchDir = async (uuid: string): Promise<Dir | undefined> => {
			if (!isUuid(uuid)) {
				return undefined
			}

			const dir = await c.getDirOptional(uuid)

			if (dir !== undefined) {
				cacheDirs([dir])
			}

			return dir
		}

		return await resolveDirectoryRoute(path, rootUuid, { lookup: fetchDir, above: fetchDir })
	},

	// ── Contacts ─────────────────────────────────────────────────────────────
	// Plain pass-throughs, same shape as getDirectory/getUserInfo above — every returned record is
	// flat scalars (no enum-typed field, unlike e.g. DirPublicLinkRW's password union, so no shim
	// needed), and every bigint field (userId/lastActive/timestamp) crosses Comlink via structured
	// clone already. No worker-side cache: unlike a directory, a contact is never re-resolved by
	// uuid from an unrelated op, so there is nothing here for a cache to save a round trip on.
	getContacts(): Promise<Contact[]> {
		return requireClient().getContacts()
	},
	getBlockedContacts(): Promise<BlockedContact[]> {
		return requireClient().getBlockedContacts()
	},
	listIncomingContactRequests(): Promise<ContactRequestIn[]> {
		return requireClient().listIncomingContactRequests()
	},
	listOutgoingContactRequests(): Promise<ContactRequestOut[]> {
		return requireClient().listOutgoingContactRequests()
	},
	// Returns the new outgoing request's uuid.
	sendContactRequest(email: string): Promise<string> {
		return requireClient().sendContactRequest(email)
	},
	// Returns the newly created contact's uuid.
	acceptContactRequest(uuid: string): Promise<string> {
		return requireClient().acceptContactRequest(uuid)
	},
	denyContactRequest(uuid: string): Promise<void> {
		return requireClient().denyContactRequest(uuid)
	},
	cancelContactRequest(uuid: string): Promise<void> {
		return requireClient().cancelContactRequest(uuid)
	},
	// Email-keyed — every other op in this section takes a uuid — returns the new BlockedContact's
	// uuid.
	blockContact(email: string): Promise<string> {
		return requireClient().blockContact(email)
	},
	unblockContact(uuid: string): Promise<void> {
		return requireClient().unblockContact(uuid)
	},
	deleteContact(uuid: string): Promise<void> {
		return requireClient().deleteContact(uuid)
	},
	// ── Notes ────────────────────────────────────────────────────────────────
	// Plain pass-throughs, same shape as the Contacts section above — no note method on the wasm
	// surface takes an AbortSignal/options param (unlike drive's download/upload ops), so none is
	// plumbed through here. No worker-side cache: features/notes/queries owns the note list as one
	// TanStack Query cache slice instead.
	listNotes(): Promise<Note[]> {
		return requireClient().listNotes()
	},
	getNoteContent(note: Note): Promise<string | undefined> {
		return requireClient().getNoteContent(note)
	},
	createNote(title?: string): Promise<Note> {
		return requireClient().createNote(title)
	},
	setNoteContent(note: Note, content: string, preview: string): Promise<Note> {
		return requireClient().setNoteContent(note, content, preview)
	},
	setNoteTitle(note: Note, title: string): Promise<Note> {
		return requireClient().setNoteTitle(note, title)
	},
	setNoteType(note: Note, noteType: NoteType, knownContent?: string): Promise<Note> {
		return requireClient().setNoteType(note, noteType, knownContent)
	},
	duplicateNote(note: Note): Promise<DuplicateNoteResponse> {
		return requireClient().duplicateNote(note)
	},
	setNotePinned(note: Note, pinned: boolean): Promise<Note> {
		return requireClient().setNotePinned(note, pinned)
	},
	setNoteFavorited(note: Note, favorite: boolean): Promise<Note> {
		return requireClient().setNoteFavorited(note, favorite)
	},
	archiveNote(note: Note): Promise<Note> {
		return requireClient().archiveNote(note)
	},
	restoreNote(note: Note): Promise<Note> {
		return requireClient().restoreNote(note)
	},
	trashNote(note: Note): Promise<Note> {
		return requireClient().trashNote(note)
	},
	deleteNote(note: Note): Promise<void> {
		return requireClient().deleteNote(note)
	},
	getNoteHistory(note: Note): Promise<NoteHistory[]> {
		return requireClient().getNoteHistory(note)
	},
	restoreNoteFromHistory(note: Note, history: NoteHistory): Promise<Note> {
		return requireClient().restoreNoteFromHistory(note, history)
	},
	listNoteTags(): Promise<NoteTag[]> {
		return requireClient().listNoteTags()
	},
	createNoteTag(name: string): Promise<NoteTag> {
		return requireClient().createNoteTag(name)
	},
	renameNoteTag(tag: NoteTag, name: string): Promise<NoteTag> {
		return requireClient().renameNoteTag(tag, name)
	},
	deleteNoteTag(tag: NoteTag): Promise<void> {
		return requireClient().deleteNoteTag(tag)
	},
	setNoteTagFavorited(tag: NoteTag, favorite: boolean): Promise<NoteTag> {
		return requireClient().setNoteTagFavorited(tag, favorite)
	},
	addTagToNote(note: Note, tag: NoteTag): Promise<AddTagToNoteResponse> {
		return requireClient().addTagToNote(note, tag)
	},
	removeTagFromNote(note: Note, tag: NoteTag): Promise<Note> {
		return requireClient().removeTagFromNote(note, tag)
	},
	addNoteParticipant(note: Note, contact: Contact, write: boolean): Promise<Note> {
		return requireClient().addNoteParticipant(note, contact, write)
	},
	removeNoteParticipant(note: Note, participantId: bigint): Promise<Note> {
		return requireClient().removeNoteParticipant(note, participantId)
	},
	setNoteParticipantPermission(noteUuid: string, participant: NoteParticipant, write: boolean): Promise<NoteParticipant> {
		return requireClient().setNoteParticipantPermission(noteUuid, participant, write)
	},
	// ── Chats ────────────────────────────────────────────────────────────────
	// Plain pass-throughs, same shape as the Notes section above — no chat method on the wasm
	// surface takes an AbortSignal/options param either, so none is plumbed through here. Skips
	// listMessages (mobile always uses listMessagesBefore, even for the initial load),
	// getChatUnreadCount (unread is derived client-side from cached messages, not a per-chat SDK
	// round trip) and updateChatOnlineStatus (compiled-in but unreachable from any mobile product
	// code path — vestigial). No worker-side cache: features/chats/
	// queries owns the chat list + per-chat message arrays as TanStack Query cache slices, same as
	// notes. sendChatMessage is a trivial pass-through — it returns the sent message on the
	// *chat's* lastMessage, not a bare ChatMessage, unwrapped by the send-outbox call site
	// (features/chats/lib/sync.ts), not here.
	listChats(): Promise<Chat[]> {
		return requireClient().listChats()
	},
	getChat(uuid: string): Promise<Chat | undefined> {
		return requireClient().getChat(uuid)
	},
	listMessagesBefore(chat: Chat, before: bigint): Promise<ChatMessage[]> {
		return requireClient().listMessagesBefore(chat, before)
	},
	createChat(contacts: Contact[]): Promise<Chat> {
		return requireClient().createChat(contacts)
	},
	renameChat(chat: Chat, newName: string): Promise<Chat> {
		return requireClient().renameChat(chat, newName)
	},
	muteChat(chat: Chat, mute: boolean): Promise<Chat> {
		return requireClient().muteChat(chat, mute)
	},
	leaveChat(chat: Chat): Promise<void> {
		return requireClient().leaveChat(chat)
	},
	deleteChat(chat: Chat): Promise<void> {
		return requireClient().deleteChat(chat)
	},
	addChatParticipant(chat: Chat, contact: Contact): Promise<Chat> {
		return requireClient().addChatParticipant(chat, contact)
	},
	removeChatParticipant(chat: Chat, participantId: bigint): Promise<Chat> {
		return requireClient().removeChatParticipant(chat, participantId)
	},
	markChatRead(chat: Chat): Promise<void> {
		return requireClient().markChatRead(chat)
	},
	updateLastChatFocusTimesNow(chats: Chat[]): Promise<Chat[]> {
		return requireClient().updateLastChatFocusTimesNow(chats)
	},
	sendChatMessage(chat: Chat, message: string, replyTo?: ChatMessagePartial): Promise<Chat> {
		return requireClient().sendChatMessage(chat, message, replyTo)
	},
	editMessage(chat: Chat, message: ChatMessage, newMessage: string): Promise<ChatMessage> {
		return requireClient().editMessage(chat, message, newMessage)
	},
	deleteMessage(chat: Chat, message: ChatMessage): Promise<Chat> {
		return requireClient().deleteMessage(chat, message)
	},
	disableMessageEmbed(message: ChatMessage): Promise<ChatMessage> {
		return requireClient().disableMessageEmbed(message)
	},
	sendTypingSignal(chat: Chat, signalType: ChatTypingType): Promise<void> {
		return requireClient().sendTypingSignal(chat, signalType)
	},
	// ── Sharing ──────────────────────────────────────────────────────────────
	// shareDir reports the bytes of the tree it lists, then the items it shares ((0, total) once the listing
	// is in, then after each). Both are the caller's Comlink proxies, wrapped in plain worker-side fns like
	// uploadFile's and throttled the same way, so a large tree's ticks don't each cross the boundary.
	async shareDirectory(
		dir: Dir,
		contact: Contact,
		onProgress: (bytes: number, totalBytes: number | undefined) => void,
		onItems: (sharedItems: number, totalItems: number) => void
	): Promise<void> {
		const bytes = throttledProgress(onProgress)
		const items = throttledProgress(onItems)

		try {
			await requireClient().shareDir(
				dir,
				contact,
				(downloadedBytes, totalBytes) => {
					bytes.progress(downloadedBytes, totalBytes)
				},
				(sharedItems, totalItems) => {
					items.progress(sharedItems, totalItems)
				}
			)
		} finally {
			bytes.finish()
			items.finish()
		}
	},
	async shareFile(file: File, contact: Contact): Promise<void> {
		const c = requireClient()
		await c.shareFile(await ownedFile(c, file), contact)
	},
	// Shared-root listings return the raw SDK result (the query narrows + context-tags, mirroring
	// listDirectory) and cache each returned dir's share context so a nested listing by uuid resolves.
	async listSharedInRoot(): Promise<SharedRootDirsAndFiles> {
		const result = await requireClient().listInShared()
		cacheSharedRootContexts(result.dirs)
		return result
	},
	async listSharedOutRoot(contact?: Contact | null): Promise<SharedRootDirsAndFiles> {
		const result = await requireClient().listOutShared(contact ?? undefined)
		cacheSharedRootContexts(result.dirs)
		return result
	},
	// Browsing into a shared directory: resolve the dir+role cached from a prior shared listing, list
	// it, cache the children for further descent, and return the role so the query can context-tag the
	// nested items before narrowing. The context map is worker memory only, so a fresh worker (reload,
	// bookmark, restored tab, pasted URL) always misses it — `hint` carries the route splat's own
	// ancestor chain so the walk can be redone. Only then is a miss a hard not-found; there is no
	// by-uuid resolver on the wasm surface to fall back to.
	async listSharedDirectory(uuid: string, hint?: SharedPathHint): Promise<SharedNestedListing> {
		const c = requireClient()
		const context = await sharedDirContextOf(c, uuid, hint)
		const result = await c.listSharedDir(context.dir, context.role)
		for (const dir of result.dirs) {
			cacheSharedDirContext(dir.inner.uuid, { dir, role: context.role })
		}
		return { dirs: result.dirs, files: result.files, role: context.role }
	},
	// A slideshow's "include subdirectories" list of a shared directory: the whole subtree in one listing, every dir
	// (cached for descent like listSharedDirectory's) but only slideable files, in the slideshow's order.
	async listSlideshowShared(dirUuid: string, rules: SlideshowOrderRules, hint?: SharedPathHint): Promise<SharedNestedListing> {
		const c = requireClient()
		const context = await sharedDirContextOf(c, dirUuid, hint)
		const result = await c.listDirRecursive({ dir: context.dir, shareInfo: context.role }, () => undefined)
		const dirs = result.dirs.filter((d): d is Extract<NonRootDirTagged, { type: "shared" }> => d.type === "shared")

		for (const dir of dirs) {
			cacheSharedDirContext(dir.inner.uuid, { dir, role: context.role })
		}

		return {
			dirs,
			files: orderSlideshowFiles(
				dirs.map(entry => entry.inner),
				result.files,
				rules,
				isSlideable
			),
			role: context.role
		}
	},
	// Stops sharing a shared-root item (a directory shared out, or an item shared in the caller wants
	// gone).
	removeSharedItem(item: SharedRootItem): Promise<void> {
		return requireClient().removeSharedItem(item)
	},
	// ── Thumbnails ───────────────────────────────────────────────────────────
	// Every thumbnail DECODE runs in the thumbnail SDK worker (lib/sdk/thumbnailSdk.ts), never here: wasm memory
	// never shrinks, and this worker lives for the whole session. Persisting stays here, beside the OPFS store.
	// Persists thumbnail bytes a CLIENT-side generator produced outside this worker — the video and
	// pdf generators decode on the main thread and route their result through here, as does every
	// thumbnail the thumbnail SDK worker decodes. Callers Comlink.transfer the buffer in,
	// never clone; rejection is the caller's own to handle (mirrors writeThumb's own propagation past
	// the second-open collision it already swallows). Arms the once-per-session cache sweep too (see
	// armThumbSweep).
	async storeThumbnail(uuid: string, bytes: Uint8Array): Promise<void> {
		armThumbSweep()
		noteThumbWrites(1)
		await writeThumb(uuid, bytes)
	},
	// A copied file's thumbnail from its source's cache entry (see copyThumbs).
	copyThumbnails(copies: ThumbnailCopy[]): Promise<void> {
		armThumbSweep()
		noteThumbWrites(copies.length)

		return copyThumbs(copies)
	},
	// A sign-out started, in this tab or another (lib/signOutPending.ts, which a worker can't read): see holdThumbWrites.
	holdThumbnailWrites(): void {
		holdThumbWrites()
	},
	// ── Audio metadata ───────────────────────────────────────────────────────
	// Tags plus a cover thumbnail for one audio file, parsed here so the parser's reads go straight to
	// the SDK by range. The cover is decoded through `makeThumbnail`, a Comlink proxy onto the thumbnail SDK; the
	// thumbnail is stored in the thumbnail cache under the file's uuid and also handed back, so the caller need not
	// read it again.
	// Cancelled through cancelPreviewDownload(previewToken), like the other preview reads. `skipCover`: a re-read
	// for the ReplayGain tags alone, which neither reads nor stores the cover.
	async readAudioMetadata(
		file: AnyFile,
		uuid: string,
		mime: string,
		previewToken: string,
		options: { skipCover?: boolean },
		makeThumbnail: AudioMetadataDeps["makeThumbnail"]
	): Promise<AudioMetadataResult> {
		const c = requireClient()

		return runAudioMetadata(uuid, previewToken, options.skipCover === true, makeThumbnail, deps =>
			parseAudioMetadata(Number(file.size), mime, (start, end) => readFileRange(c, file, start, end, deps.signal, true), deps)
		)
	},
	// ── Video probe ──────────────────────────────────────────────────────────
	// One tier of a video's container probe (@filen/shared/videos), its range reads going straight to the SDK
	// so only the small record crosses back. Null for a file that is no MP4/MOV/Matroska/WebM; a failed
	// or cancelled download throws. Cancelled through cancelPreviewDownload(previewToken), like the other
	// preview reads. The uuid keeps the call shape of readAudioMetadata, whose caller keys by it too.
	readVideoProbe(file: AnyFile, _uuid: string, tier: ProbeTier, previewToken: string): Promise<VideoProbe | null> {
		return probeWith(readFileRange, requireClient(), file, tier, previewToken)
	},
	// Persists an artwork image (features/videos/lib/artwork.ts) in the Videos art store, under its own cap.
	async storeArt(key: string, bytes: Uint8Array): Promise<void> {
		artSweeper.arm()
		artSweeper.noteWrites(1)
		await writeStoreEntry(ART_STORE, key, bytes)
	},
	// ── Range port ───────────────────────────────────────────────────────────
	// Serves `file`'s decrypted byte ranges on `port` (lib/media/rangePort) for a reader in another
	// worker, so playback reads go straight from here to the remuxer. Lives until the reader closes the
	// port or cancelPreviewDownload(previewToken) aborts every port of the token. The byte layer's file origin
	// (openOriginRangePort) serves it; downloadFileBytes stays its own, for the progress its cancel reads.
	openRangePort(port: MessagePort, file: AnyFile, previewToken: string): void {
		requireClient()
		serveOriginRangePort(port, { kind: "file", file }, previewToken)
	},
	// Serves `file`'s decrypted blocks into a PDF engine's sync range `buffer` (lib/media/syncRange.ts): the engine
	// reads them synchronously from the buffer, this worker writes them and reads ahead. The page holds `readerLock`
	// while the engine lives.
	openSyncRange(buffer: SharedArrayBuffer, port: MessagePort, file: AnyFile, previewToken: string, readerLock: string): void {
		requireClient()
		serveOriginSyncRange(buffer, port, { kind: "file", file }, previewToken, readerLock)
	},
	// ── Byte origins (lib/sdk/byteOrigin.ts) ─────────────────────────────────
	// Opens the archive `archive` for reads under the caller's `id`: through the public-link client when `anon`, else
	// the session's. Nothing is read before its first call.
	openArchiveReader(id: string, archive: AnyFile, anon: boolean, password: string | undefined): void {
		if (!anon) {
			requireClient()
		}

		archiveReaders.register(id, archive, anon, password)
	},
	// Opens the archive in the entry `entry` of the reader `parentId` for reads under the caller's `id`, through that reader
	// (on the parent's client), with its own `password`; it closes with its parent. Nothing is read before its first call;
	// with the parent closed already, every read is a cancel.
	openNestedArchiveReader(id: string, parentId: string, entry: ArchiveEntryId, password: string | undefined): void {
		archiveReaders.registerNested(id, parentId, entry, password)
	},
	// Gives up what the reader holds. Its leases' reads fail from then on.
	closeArchiveReader(id: string): void {
		archiveReaders.close(id)
	},
	// What the reader holds decoded ahead: above a little, the page closes it at once rather than let it linger.
	archiveReaderHeldBytes(id: string): number {
		return archiveReaders.heldBytes(id)
	},
	// One entry of the reader `readerId`, read whole as `plan` says, named by the origins `id` builds; `events` hears
	// its reads (a Comlink proxy). On a closed reader its reads fail as cancelled.
	leaseArchiveEntry(id: string, readerId: string, plan: EntryReadPlan, events: EntryReaderEvents): void {
		const anon = archiveReaders.anon(readerId)

		entryLeaseReaders.set(id, readerId)
		archiveReaders.lease(readerId)
		registerEntryReader(id, {
			// A reader closed already reads nothing, on either client: a cancel, not a client mismatch.
			anon: anon ?? false,
			closed: !archiveReaders.has(readerId),
			// A range read and a preview walk check no password themselves: one the SDK refuses on the way is told like a
			// whole read's, so the page asks again instead of showing a playback or preview failure.
			range: (entry, start, end, signal) =>
				archiveReaders.readRange(readerId, entry, start, end, signal).catch((e: unknown) => {
					tellPasswordFailure(events, e)

					throw e
				}),
			embeddedPreview: (entry, writer, signal) =>
				archiveReaders.embeddedPreview(readerId, entry, writer, signal).catch((e: unknown) => {
					tellPasswordFailure(events, e)

					throw e
				}),
			read: (entry, size, signal) =>
				archiveReaders.readWhole(
					readerId,
					entry,
					size,
					plan,
					{
						phase: phase => {
							events.phase(phase)
						},
						verified: () => {
							events.verified()
						},
						failed: error => {
							events.failed(asErrorDTO(error))
						}
					},
					signal
				)
		})
	},
	// How the reader's entry `entry` can be read (mapped, seekable, whole, sequential): what an entry origin's `access`
	// says, so a viewer streams a mapped or seekable entry by range instead of holding it whole. Cancelled by its token
	// (cancelPreviewDownload), with whatever it read for the answer (a tar's listing read again).
	async archiveEntryAccess(readerId: string, entry: ArchiveEntryId, previewToken: string): Promise<EntryAccessKind> {
		const controller = new AbortController()

		registerPreviewAbort(previewToken, controller)
		try {
			return await archiveReaders.byteAccess(readerId, entry, controller.signal)
		} finally {
			if (previewAborts.get(previewToken) === controller) {
				previewAborts.delete(previewToken)
			}
		}
	},
	releaseArchiveEntry(id: string): void {
		const readerId = entryLeaseReaders.get(id)

		entryLeaseReaders.delete(id)
		releaseEntryReader(id)

		if (readerId !== undefined) {
			archiveReaders.unlease(readerId)
		}
	},
	// The origin calls below take the asking surface's `access` and refuse, a second time after the page, an origin a
	// public link's surface may not read.
	// openRangePort for any origin the SDK reads. Ports opened under one token share its cancel and one source per
	// origin; each lives until its reader closes it.
	openOriginRangePort(port: MessagePort, origin: ByteOrigin, access: OriginAccess, previewToken: string): void {
		requireOriginAccess(origin, access)
		serveOriginRangePort(port, origin, previewToken)
	},
	// openSyncRange for an origin read by ranges; a whole one is transferred to the engine instead.
	openOriginSyncRange(
		buffer: SharedArrayBuffer,
		port: MessagePort,
		origin: ByteOrigin,
		access: OriginAccess,
		previewToken: string,
		readerLock: string
	): void {
		requireOriginAccess(origin, access)
		serveOriginSyncRange(buffer, port, origin, previewToken, readerLock)
	},
	// An origin's whole bytes, at most `cap`, transferred back and never kept here (the page's loadOriginBytes caches
	// them). Cancelled by its token.
	async downloadOriginBytes(origin: ByteOrigin, access: OriginAccess, cap: number, previewToken: string): Promise<Uint8Array> {
		requireOriginAccess(origin, access)

		const source = originSource(origin, originDeps)
		const controller = new AbortController()

		registerPreviewAbort(previewToken, controller)
		try {
			const bytes = await source.readWhole(cap, controller.signal)

			return Comlink.transfer(bytes, [bytes.buffer])
		} finally {
			if (previewAborts.get(previewToken) === controller) {
				previewAborts.delete(previewToken)
			}

			source.release()
		}
	},
	// readVideoProbe for any origin the SDK reads.
	async readOriginProbe(origin: ByteOrigin, access: OriginAccess, tier: ProbeTier, previewToken: string): Promise<VideoProbe | null> {
		requireOriginAccess(origin, access)

		const source = originSource(origin, originDeps)

		try {
			return await probeRead(source.size, source.read, tier, previewToken)
		} finally {
			source.release()
		}
	},
	// fetchRawPreview for a drive or public-link file origin, or an archive's mapped or seekable RAW entry (walked by
	// range through its reader, never held whole); a bytes origin has none.
	async fetchOriginRawPreview(origin: ByteOrigin, access: OriginAccess, previewToken: string): Promise<RawPreviewResult> {
		requireOriginAccess(origin, access)

		if (origin.kind === "entry") {
			const record = entryReader(origin.reader)

			if (record === undefined || record.closed === true) {
				throw readerClosed()
			}

			if (record.anon !== origin.anon || record.embeddedPreview === undefined) {
				throw new Error("archive reader belongs to the other client")
			}

			const walk = record.embeddedPreview

			return await writeRawPreview(previewToken, params =>
				walk(origin.entry, params.writer, params.managedFuture.abortSignal ?? new AbortController().signal)
			)
		}

		const ref = originFile(origin)

		if (ref === null) {
			throw new Error("only a file origin has an embedded preview read")
		}

		if (ref.anon) {
			return await withLinkedUnauth(unauth =>
				writeRawPreview(previewToken, params => unauth.writeEmbeddedPreview({ file: ref.file, ...params }))
			)
		}

		const c = requireClient()

		return await writeRawPreview(previewToken, params => c.writeEmbeddedPreview({ file: ref.file, ...params }))
	},
	// ── Search ───────────────────────────────────────────────────────────────
	// Thin pass-throughs onto the single searchEngine instance (searchEngine.ts owns the actual
	// wasm handle lifecycle — it can't cross Comlink). `onPush` arrives as the caller's
	// Comlink.proxy, same shape as uploadFile/downloadFileToWriter's onProgress above; the engine
	// stores and calls it directly and never hands it to a wasm call itself, so no extra wrap
	// belongs at this boundary (see searchEngine.ts's own statusListener/listener comments).
	searchOpen(params: { rootUuid: string | null; name: string }, onPush: (p: SearchPush) => void): Promise<SequencedSnapshotDTO> {
		return searchEngine.open(requireClient(), params, onPush)
	},
	// ── Videos library index ─────────────────────────────────────────────────
	// The drive's latest event id: one small request, compared against stored watermarks.
	async getLastDriveEventId(): Promise<bigint> {
		return (await requireClient().getLastEventIds()).drive
	},
	// Sets the library roots; resolves whether a check against the drive is needed (videoIndexCheck).
	videoIndexConfigure(roots: IndexRootConfig[]): Promise<boolean> {
		return videoIndex.configure(roots)
	},
	// Sets the library configuration's manual corrections; a changed set classifies again.
	videoIndexSetOverrides(overrides: Parameters<VideoIndexEngine["setOverrides"]>[0]): void {
		videoIndex.setOverrides(overrides)
	},
	// The `.ts`/`.mts` files a content read found to be TypeScript; a changed set classifies again.
	videoIndexSetNotTransportStreams(uuids: string[]): void {
		videoIndex.setNotTransportStreams(uuids)
	},
	// `watermark` is the caller's getLastDriveEventId result when it has one, so the check costs no request.
	videoIndexCheck(watermark?: bigint): Promise<void> {
		return videoIndex.check(watermark)
	},
	// A root's index: brought current when unchecked, or walked again whatever the floor with `rescan`.
	async listVideoRoot(rootUuid: string, options: { rescan: boolean }): Promise<VideoRootStatus | null> {
		await (options.rescan ? videoIndex.rescan(rootUuid) : videoIndex.check())

		return videoIndex.rootStatuses().find(status => status.uuid === rootUuid) ?? null
	},
	// One subscriber per worker (the main thread's library client); a new one replaces it. `onUpdate` is the
	// caller's Comlink.proxy, wrapped in a plain fn like every other callback here.
	videoIndexSubscribe(onUpdate: (update: VideoIndexUpdate) => void): void {
		videoIndexUnsubscribe?.()
		videoIndexUnsubscribe = videoIndex.subscribe(update => {
			onUpdate(update)
		})
	},
	// Drops the result of a root's walk under way (the walk itself can't be aborted).
	stopVideoRootWalk(rootUuid: string): void {
		videoIndex.stopWalk(rootUuid)
	},
	// The signed-in account, by its drive root (no request): what the library's cached state is scoped to.
	videoIndexAccount(): string {
		return requireClient().root().uuid
	},
	videoIndexSetWriter(writer: boolean): void {
		videoIndex.setWriter(writer)
	},
	videoIndexFlush(): Promise<void> {
		return videoIndex.flush()
	},
	// A slot's art candidates for a title, naming files by keyless ref (resolved with playableVideoFiles).
	videoTitleArt(id: string, slot: ArtSlotCode): Promise<TitleArtCandidates | null> {
		return videoIndex.titleArt(id, slot)
	},
	videoTitleDetail(id: string): Promise<VideoTitleDetail | null> {
		return videoIndex.titleDetail(id)
	},
	// One video's art candidates: an episode's own still, else its title's.
	videoItemArt(titleId: string, stableUuid: string, slot: ArtSlotCode): Promise<TitleArtCandidates | null> {
		return videoIndex.itemArt(titleId, stableUuid, slot)
	},
	// Playable drive files for indexed videos and sidecars, rebuilt from the index on request.
	playableVideoFiles(stableUuids: string[]): Promise<File[]> {
		return videoIndex.playableFiles(stableUuids)
	},
	// The library catalog, a screen at a time: home rows, a grid page, search results, one title (all keyless).
	videoCatalogHome(query: HomeQuery): Promise<HomeResult> {
		return videoIndex.catalogHome(query)
	},
	// `ticket`: names the call for videoCatalogAbandon (sent when the page no longer shows the query).
	videoCatalogGrid(query: GridQuery, start: number, count: number, ticket?: number): Promise<GridPage> {
		return videoIndex.catalogGrid(query, start, count, ticket)
	},
	videoCatalogGridIds(query: GridQuery, start: number, end: number): Promise<string[]> {
		return videoIndex.catalogGridIds(query, start, end)
	},
	// Where the titles' corrections are stored and what the classifier made of them (Set as, Hide), keyless.
	videoCorrectionTargets(ids: string[]): Promise<VideoCorrectionTarget[]> {
		return videoIndex.correctionTargets(ids)
	},
	videoCatalogAbandon(ticket: number): void {
		videoIndex.catalogAbandon(ticket)
	},
	videoCatalogSearch(query: string): Promise<SearchResult> {
		return videoIndex.catalogSearch(query)
	},
	videoCatalogTitle(id: string): Promise<VideoTitleView | null> {
		return videoIndex.catalogTitle(id)
	},
	videoCatalogHidden(): Promise<VideoTitleView[]> {
		return videoIndex.catalogHidden()
	},
	videoCatalogSeries(): Promise<{ id: string; title: string }[]> {
		return videoIndex.catalogSeries()
	},
	videoCatalogMarkTargets(titleId: string, group: string | null): Promise<string[]> {
		return videoIndex.catalogMarkTargets(titleId, group)
	},
	videoCatalogNextMovie(titleId: string): Promise<{ id: string; title: string } | null> {
		return videoIndex.catalogNextMovie(titleId)
	},
	// The page's watch state and probe facts, changes only: what the catalog's rows, filters and sorts read.
	videoCatalogSetWatch(update: WatchUpdate): void {
		videoIndex.setWatch(update)
	},
	videoCatalogSetFacts(update: FactsUpdate): Promise<FactsResult> {
		return videoIndex.setFacts(update)
	},
	// A directory's chain from the drive root down to itself (both included), for root validation and paths; null
	// when it doesn't resolve or sits in the trash. Costs one request per ancestor (getItemPath reads each), so the
	// caller keeps the result.
	async directoryRootChain(uuid: string): Promise<{ uuid: string; name: string }[] | null> {
		const c = requireClient()
		const driveRoot = c.root()

		if (uuid === driveRoot.uuid) {
			return [{ uuid, name: "" }]
		}

		// Its own name and parent come from this copy: one cached before a gap in the events may be out of date.
		const dir = await (isNameUnverified(uuid) ? readOwnedDir(c, uuid) : resolveLiveDir(c, uuid))

		if (dir === undefined || dir.parent === "trash") {
			return null
		}

		const { ancestors } = await cachedItemPath(c, dir)

		return [
			{ uuid: driveRoot.uuid, name: "" },
			...ancestors
				.filter(ancestor => ancestor.uuid !== driveRoot.uuid)
				.map(ancestor => ({ uuid: ancestor.uuid, name: dirName(ancestor.meta) })),
			{ uuid: dir.uuid, name: dirName(dir.meta) }
		]
	},
	// ── Realtime socket ────────────────────────────────────────────────────────
	// The first-ever socket wiring: one subscription for the whole app. `onEvent` arrives as the
	// caller's Comlink.proxy — wrapped in a plain worker-side fn (`event => onEvent(event)`), never
	// handed to the wasm call as the proxy object itself, same rule as uploadFile/searchOpen's callbacks.
	// `null` event_types subscribes to EVERY category (SocketEventTypeNames is a dangling type on the
	// wasm surface — always null, switch on event.type main-side). Idempotent: frees any prior handle
	// first so a re-subscribe never leaks. Note the plain-callback + `.free()` form here, NOT the uniffi
	// `{ onEvent }` object + `.uniffiDestroy()` mobile uses — that shape does not exist on wasm.
	async subscribeToSocket(onEvent: (event: SocketEvent) => void): Promise<void> {
		const c = requireClient()
		const subscription = ++socketSubscription

		freeSocketListener()

		let sawReconnecting = false

		const listener = await c.addEventListener(event => {
			if (subscription !== socketSubscription) {
				return
			}

			// The worker's own consumers first. The directory cache leads: the walk a drive event starts, and the names and
			// paths the main thread asks for on it, are read through it.
			if (event.type === "drive") {
				applyDirectoryEvent(event.inner)
			}

			// A walk begun before a drive event can't be shared after it, and the Videos index patches itself before the
			// main thread hears of the event.
			if (
				event.type === "drive" ||
				event.type === "driveMalformed" ||
				event.type === "reconnecting" ||
				event.type === "authSuccess"
			) {
				walkCoordinator.invalidate()
			}

			// The authSuccess that ends a gap marks the names again: one looked up during it may have changed since. A
			// session's first ends none.
			if (event.type === "driveMalformed" || event.type === "reconnecting" || (event.type === "authSuccess" && sawReconnecting)) {
				markNamesUnverified()
			}

			if (event.type === "reconnecting" || event.type === "authSuccess") {
				sawReconnecting = event.type === "reconnecting"
			}

			videoIndex.onSocketEvent(event)
			onEvent(event)
		}, null)

		// It resolves only once connected: subscribed again, unsubscribed or on another client by now.
		if (subscription !== socketSubscription || client !== c) {
			listener.free()

			return
		}

		socketListener = listener
	},
	// Tears the subscription down (logout, before the client is released). A no-op once already freed.
	unsubscribeFromSocket(): void {
		socketSubscription++
		freeSocketListener()
	},
	// Cuts a reconnect backoff pause short. The SDK ignores it while the socket is connected or connecting
	// and with no socket (signed out, unsubscribed), coalesces a burst, and never rejects.
	async reconnectSocket(): Promise<void> {
		await client?.reconnectSocket()
	},
	// The reachability probe: one GET v3/health, with no retry. The signed-in client answers it directly;
	// signed out, one unauthed client kept for it does, reusing its connection. Wasm takes no AbortSignal, so a
	// caller that gives up leaves the request running to its own end.
	async health(): Promise<void> {
		if (client !== null) {
			await client.health()

			return
		}

		probeUnauth ??= UnauthClient.from_config(clientConfig)

		const call = probeUnauth.health()

		probeUnauthCall = call.catch(() => undefined)

		await call
	},
	searchSetName(name: string): Promise<boolean> {
		return searchEngine.setName(name)
	},
	searchClose(): Promise<void> {
		return searchEngine.close()
	},
	// The assistant's one-shot search, on a handle beside the user's (searchEngine.ts). `onProgress` is the
	// caller's Comlink.proxy; the engine throttles it and never hands it to wasm.
	searchQuery(
		params: { rootUuid: string | null; names: readonly string[]; itemType?: "all" | "file" | "dir" },
		options: QueryTiming & { id?: number },
		onProgress?: (progress: SearchQueryProgress) => void
	): Promise<SearchQueryResult> {
		return searchEngine.query(requireClient(), params, options, onProgress)
	},
	searchQueryCancel(id: number): void {
		searchEngine.cancelQuery(id)
	},
	// Another tab is signing this account out: every search closes and none opens again with this client, so this tab
	// doesn't fill the search cache that sign-out purges.
	searchShutdown(): Promise<void> {
		return searchEngine.shutdown(client)
	},
	// Closes every search BEFORE releasing the client — searchEngine.ts's teardown calls
	// close()/free() on handles that belong to THIS client; releasing it first would race that.
	// Detached first, so no new op takes a lock, then the releases still in flight get a bounded wait on the
	// detached handle: a sign-out that cut them short would leave the next sign-in waiting out the leases.
	// A user's sign-out (`purgeCache`) also deletes the search cache the SDK keeps in OPFS, alongside that wait;
	// one cut short stays recorded in OPFS and the next tab to open the cache deletes it first, or the next boot
	// that ends signed out (lib/sdk/searchCacheSweep.ts). Dropping a stale or imported client keeps it: the account
	// may still be signed in.
	async logout(options?: { purgeCache?: boolean }): Promise<void> {
		await searchEngine.shutdown()
		const prev = detachClient()
		if (prev !== null) {
			// The calls that take an abort end now; the rest settle on their own before the client is freed.
			for (const controls of transferControls.values()) {
				controls.abort.abort(cancelledError("cancelled"))
			}
			for (const controller of previewAborts.values()) {
				controller.abort()
			}
			const [waited, purged] = await Promise.all([
				runTimeout(() => prev.waitForLockReleases(), SIGN_OUT_LOCK_RELEASE_TIMEOUT_MS),
				options?.purgeCache === true ? runTimeout(() => prev.purgeCache(), SIGN_OUT_CACHE_PURGE_TIMEOUT_MS) : null
			])
			if (!waited.success) {
				log.warn("sdk.worker", "lock releases did not finish before sign-out; continuing", waited.error)
			}
			if (purged !== null && !purged.success) {
				log.warn("sdk.worker", "search cache purge did not finish before sign-out; the next cache open completes it", purged.error)
			}
		} else if (options?.purgeCache === true) {
			// No live client to purge with (released after a failed op): the persisted cache stays until the next boot
			// that ends signed out sweeps it.
			log.warn("sdk.worker", "search cache purge skipped at sign-out: no live client")
		}
		freeWhenIdle(prev)
	},
	// Forwarded by lib/sdk/cachePageState.ts at install and on every visibilitychange, pagehide and pageshow; kept for
	// the next client.
	setCachePageState(state: CachePageState): void {
		cachePageState = state
		if (client !== null) {
			applyCachePageState(client)
		}
	},
	// Registered once by lib/sdk/client.ts before any client exists; attaches to a live client too.
	// Desktop app only: the host's files-at-once turns for uploadFile (workers/fileTurns.ts), registered by
	// lib/sdk/client.ts before any upload.
	setFileTurnBroker(broker: FileTurnBroker): void {
		setFileTurnBroker(broker)
	},
	setLockSink(sink: (event: LockEvent) => void): void {
		lockSink = sink
		if (client !== null) {
			attachLockSink(client)
		}
	},
	// The locks the page before this one owed (lib/sdk/owedLocks.ts), released by id before the first write.
	async releaseLocks(locks: LockId[]): Promise<void> {
		await requireClient().releaseLocks(locks)
	},
	hasClient(): boolean {
		return client !== null
	},
	// The drive root's uuid as the live client holds it from its session (no request); null without a client.
	driveRootUuid(): string | null {
		return client?.root().uuid ?? null
	},
	// Whether a public link's file or directory belongs to the signed-in account: only the owner can look
	// it up by uuid. False without a session, and on any failure (the caller only hides a button on it).
	async ownsItem(kind: "file" | "directory", uuid: string): Promise<boolean> {
		if (client === null) {
			return false
		}

		try {
			return (kind === "file" ? await client.getFileOptional(uuid) : await client.getDirOptional(uuid)) !== undefined
		} catch {
			return false
		}
	},
	// Called once, by boot.ts (after storage() resolves, before resumeSession()), with the persisted
	// Advanced-settings transfer and archive config. Synchronous and side-effect-free otherwise: never
	// touches the live `client`.
	setClientConfig(config: JsClientConfig): void {
		clientConfig = config
	},
	// Transfer settings the user just chose: merged into the config later clients are built with, and set
	// on the signed-in client at once (public-link clients share its state). Transfers already running keep the
	// width they fan out to; their chunks go through the new limits.
	async applyTransferConfig(config: TransferClientConfig): Promise<void> {
		clientConfig = { ...clientConfig, ...config }

		const current = client

		if (current === null) {
			return
		}

		const r = await run(async () => {
			await Promise.all([
				current.setConcurrency(config.concurrency),
				current.setRequestRateLimit(config.rateLimitPerSec),
				current.setFileIoMemoryBudget(BigInt(config.fileIoMemoryBudget)),
				current.setMaxConcurrentFiles(config.maxConcurrentFiles),
				current.setBandwidthLimits(config.uploadBandwidthKilobytesPerSec, config.downloadBandwidthKilobytesPerSec)
			])
		})

		if (!r.success) {
			throw r.error
		}
	},
	// This realm's log ring (lib/log.ts), pulled by the page's Logs view and export (features/settings/lib/logs.ts).
	dumpLogs(): LogEntry[] {
		return log.dump()
	}
}
export type SdkWorkerApi = typeof api

// A failed health call is the probe's answer, not a fault; the page logs each change of outcome.
exposeWithErrorDTOs(api, "sdk.worker", new Set(["health"]))
