import * as MediaLibrary from "expo-media-library/next"
import * as MediaLibraryLegacy from "expo-media-library/legacy"
import { AppState, Platform } from "react-native"
import logger from "@/lib/logger"
import auth from "@/lib/auth"
import { type FileWithPath, AnyNormalDir, AnyNormalDir_Tags, NonRootDir_Tags } from "@filen/sdk-rs"
import { canonicalRemoteName } from "@/lib/uploadNames"
import { normalizeModificationTimestampForComparison } from "@/lib/utils"
import { type UnwrapFileMetaResult, unwrapFileMeta, unwrapDirMeta, unwrappedDirIntoDriveItem } from "@/lib/sdkUnwrap"
import { normalizeFilePathForExpo, stripUriFragmentAndQuery } from "@/lib/paths"
import { isConvertHeicToJpgEnabled, convertHeicToJpg } from "@/lib/imageConversion"
import { transplantMetadata } from "@/modules/filen-exif"
import { commitMediaWatermark, currentMediaGeneration } from "@/modules/filen-media-trigger"
import { mediaTriggerConfigKey } from "@/features/cameraUpload/mediaTriggerConfig"
import transfers from "@/features/transfers/transfers"
import * as FileSystem from "expo-file-system"
import { extnameOf } from "@/lib/previewType"
import { fileHash } from "@preeternal/react-native-file-hash"
import { run, Semaphore, fastLocaleCompare, InFlight } from "@filen/shared"
import useCameraUploadStore from "@/features/cameraUpload/store/useCameraUpload.store"
import secureStore, { useSecureStore } from "@/lib/secureStore"
import { randomUUID } from "expo-crypto"
import { newTmpFile } from "@/lib/tmp"
import { EXPO_IMAGE_MANIPULATOR_SUPPORTED_EXTENSIONS, AUTO_SYNC_MIN_INTERVAL_MS } from "@/constants"
import * as ImageManipulator from "expo-image-manipulator"
import { renderAndSave } from "@/lib/imageManipulator"
import NetInfo from "@react-native-community/netinfo"
import { computeOnline } from "@filen/shared/reachability"
import reachability from "@/lib/reachability"
import * as Battery from "expo-battery"
import { hasAllNeededMediaPermissions } from "@/hooks/useMediaPermissions"
import cache from "@/lib/cache"
import cameraUploadState, { type CameraUploadHashEntry } from "@/features/cameraUpload/cameraUploadState"
import { listCameraUploadRemote, remoteListingPosition } from "@/features/cameraUpload/remoteListing"
import i18n from "@/lib/i18n"
import {
	blake3ToHex,
	parentTreePath,
	shieldCoversModification,
	resolveCollisionSlot,
	collisionSlots,
	albumFolderTitle,
	dedupTreeKey,
	effectiveCreationTimestamp,
	composeLocalTreePath,
	rawRemoteTreePath,
	hashEntryCoversPath,
	recordedHashEntryPaths,
	recordedHashEntry,
	recordedSlots,
	recordsRemoteFile,
	recordsSuffixedSlot,
	stripFilenameExtension,
	looksLikeDifferentPhoto,
	type RecordedSlot,
	isDirUsable,
	withReleasedSharedObjectRetry,
	CAMERA_UPLOAD_REUPLOAD_DELETED_SECURE_STORE_KEY
} from "@/features/cameraUpload/cameraUploadHelpers"

// Which iOS Photos version getUri() resolves (Android ignores the option). Pinned to what the
// pipeline has always uploaded, because expo-media-library 58 moved the default for VIDEOS from the
// original to the current version: for an edited video that means different bytes (an md5 shield miss
// and a second upload), and for a slow-motion or trimmed one a full AVAssetExportSession re-encode per
// call, into a tmp file the library never deletes — work no background window can afford. Images keep
// CURRENT, the version with the user's edits rendered in, which is what they resolved to before.
const VIDEO_URI_OPTIONS: MediaLibrary.AssetUriOptions = {
	version: MediaLibrary.AssetUriVersion.ORIGINAL
}

const IMAGE_URI_OPTIONS: MediaLibrary.AssetUriOptions = {
	version: MediaLibrary.AssetUriVersion.CURRENT
}

export function assetUriOptionsFor(mediaType: MediaLibrary.MediaType): MediaLibrary.AssetUriOptions {
	return mediaType === MediaLibrary.MediaType.VIDEO ? VIDEO_URI_OPTIONS : IMAGE_URI_OPTIONS
}

type KeySettings = { compress: boolean; convertHeic: boolean }

/** recordedSlots for a listed asset. */
function recordedSlotsOf(paths: string[], file: Pick<LocalFile, "info" | "originalPath">, settings: KeySettings): Generator<RecordedSlot> {
	return recordedSlots({
		paths,
		originalPath: file.originalPath,
		name: file.info.filename,
		sortSec: Math.floor(effectiveCreationTimestamp(file.info) / 1000),
		...settings
	})
}

/**
 * The asset's own slots its entry records, for an entry that does not hold the current content at the
 * asset's key this pass (it is judged at that key otherwise, as is a legacy one, which records nothing).
 * Slots with the current content come first; an older one at the key itself ends the search.
 */
function* ownSlotsOffKey(entry: CameraUploadHashEntry | undefined, file: LocalFile, settings: KeySettings): Generator<RecordedSlot> {
	if (entry?.paths === undefined || entry.paths.includes(file.path)) {
		return
	}

	yield* recordedSlotsOf(entry.paths, file, settings)

	if (entry.stalePaths !== undefined && !entry.stalePaths.includes(file.path)) {
		yield* recordedSlotsOf(entry.stalePaths, file, settings)
	}
}

/** Whether no OTHER listed asset is keyed to the remote file `key` stands for. */
function isFreeFor(tree: LocalTree, key: string, file: LocalFile): boolean {
	const holder = tree[key]

	return holder === undefined || holder === file
}

/**
 * The slot an asset's shield entry records for it other than its key this pass: one of the asset's OWN
 * collision slots (its name and creation second), so it can only be where this asset was uploaded, and
 * not one another listed asset is keyed to. Null when there is none, or none before the key itself (see
 * ownSlotsOffKey).
 */
function recordedOwnSlot(
	entry: CameraUploadHashEntry | undefined,
	localFile: LocalFile,
	localTree: LocalTree,
	settings: KeySettings
): RecordedSlot | null {
	for (const slot of ownSlotsOffKey(entry, localFile, settings)) {
		if (slot.remoteKeys.every(key => isFreeFor(localTree, key, localFile))) {
			return slot
		}
	}

	return null
}

/** Shield entries read by id ahead of the upload gate, and the ids whose entries were dropped since. */
type ShieldPrefetch = {
	entries: Map<string, CameraUploadHashEntry>
	dropped: Set<string>
}

/**
 * "Only while charging": everything but a reported unplug counts as on power. CHARGING, FULL and
 * NOT_CHARGING (plugged in but held, e.g. by battery protection) are connected; UNKNOWN (no battery, or
 * the state cannot be read) must not block a device that may well be on power.
 */
export function isOnPower(state: Battery.BatteryState): boolean {
	return state !== Battery.BatteryState.UNPLUGGED
}

// How often a running "only while charging" pass re-reads the battery state itself (see pollPower in sync()).
const POWER_POLL_INTERVAL_MS = 20_000

// Quiet period before a pass that an unplug or mobile data stopped re-syncs once power or another network is
// back; a newer request restarts it.
export const POWER_RESYNC_DELAY_MS = 2_000

/** The battery state, or UNKNOWN (which counts as on power) when it cannot be read: never fails a pass. */
async function readBatteryState(): Promise<Battery.BatteryState> {
	try {
		return await Battery.getBatteryStateAsync()
	} catch (e) {
		logger.warn("cameraUpload", "Reading the battery state failed", { error: e })

		return Battery.BatteryState.UNKNOWN
	}
}

const configsWithDefaults = new WeakMap<Config, Config>()

/**
 * A stored config with every field present: settings added after it was saved read as their default.
 * Keeps old configs valid without rotating the store key (see VERSION). Referentially stable: a complete
 * config is returned as is, and a merged one is cached per stored object, so memoization keyed on the
 * config (and everything derived from it) survives re-renders.
 */
export function withConfigDefaults(stored: Config | null | undefined): Config {
	if (!stored) {
		return DEFAULT_CONFIG
	}

	let complete = true

	for (const key in DEFAULT_CONFIG) {
		if (!(key in stored)) {
			complete = false

			break
		}
	}

	if (complete) {
		return stored
	}

	let merged = configsWithDefaults.get(stored)

	if (merged === undefined) {
		merged = { ...DEFAULT_CONFIG, ...stored }

		configsWithDefaults.set(stored, merged)
	}

	return merged
}

export type LocalFile = {
	info: {
		mediaType: MediaLibrary.MediaType
		filename: string
		creationTime: number | null
		modificationTime: number | null
		id: string
	}
	path: string
	originalPath: string
	// The collision suffix this asset's tree key carries ("" for the base slot).
	// The upload pipeline appends it to the uploaded filename so the remote listing
	// reproduces the local key.
	collisionSuffix: string
	// Set when the asset was moved off its base key because the remote file there looks like a different
	// photo: that key. The upload gate compares content with it where it can.
	foreignBasePath?: string
	// Set when that could not be decided (the shield read failed). Not uploaded this pass: the remote file
	// at its key may be another photo's only copy.
	unverified?: boolean
}

export type RemoteFile = FileWithPath

export type LocalTree = Record<string, LocalFile>
export type RemoteTree = Record<string, RemoteFile>

// A listing plus whether it is KNOWN to be incomplete (enumeration/scan failures).
// A degraded listing's absences are not evidence of deletion — pruning and
// mirror-mode drops must only act on clean listings.
export type LocalListing = {
	tree: LocalTree
	degraded: boolean
}

export type RemoteListing = {
	tree: RemoteTree
	degraded: boolean
}

export type Config = {
	enabled: boolean
	remoteDir: AnyNormalDir | null
	albumIds: string[]
	activationTimestamp: number
	afterActivation: boolean
	includeVideos: boolean
	cellular: boolean
	background: boolean
	lowBattery: boolean
	compress: boolean
	/** Upload only while the device is on power. Absent from configs saved before it existed (read as off). */
	onlyWhileCharging: boolean
}

export const DEFAULT_CONFIG: Config = {
	enabled: false,
	albumIds: [],
	remoteDir: null,
	activationTimestamp: 0,
	afterActivation: false,
	includeVideos: false,
	cellular: false,
	background: false,
	lowBattery: false,
	compress: false,
	onlyWhileCharging: false
}

/**
 * Why a sync pass ended before reaching the upload pipeline. "cellularBlocked" also ends a pass already in
 * the pipeline when the connection becomes cellular; `uploaded` then counts what it managed before.
 *
 * Every gate in sync() returns bare, publishes no UI state (setSyncing runs AFTER all of them) and
 * logs nothing, so a run that uploaded nothing was indistinguishable from one that had nothing to
 * do — including in the background run log, which recorded "success" either way. Field reports of
 * "background upload does nothing" were undiagnosable for exactly this reason. The reason is
 * surfaced through sync()'s result so the headless task can persist it as a breadcrumb.
 */
export type CameraUploadSkipReason =
	| "alreadySyncing"
	| "coalesced"
	| "notConfigured"
	| "backgroundDisabled"
	| "noPermissions"
	| "offline"
	| "cellularBlocked"
	| "lowPower"
	| "notCharging"
	| "destinationMissing"

export const MAX_UPLOAD_FAILURES = 3
// Background runs skip assets with this many persisted budget-aborts — they
// upload on the next FOREGROUND sync, which has no run budget. Cleared on success.
export const MAX_BACKGROUND_UPLOAD_ABORTS = 2
// Critical: When changing the config type/object, increment the version to invalidate old
// CONFIGS (the secureStore key below rotates with it). Note this does NOT touch the camera-
// upload hash ledger — cameraUploadState owns its own kv prefix and is never rotated from
// here; its value-shape changes rely on in-place lazy migration instead (see
// CameraUploadHashEntry).
export const VERSION = 1

// Width of the per-delta upload worker pool in sync(). Bounds the pre-staging
// probes (getUri/md5) and keeps the stagingMutex(4) waiter queue at O(width)
// instead of O(deltas) — the mutex itself remains the binding bound for
// staged-on-disk bytes.
const UPLOAD_PIPELINE_CONCURRENCY = 16

// Narrower pool for BACKGROUND passes, matching stagingMutex(4) exactly so no worker ever parks on
// the mutex. Two reasons, both specific to a background window:
//
// `getUri()` takes no abort signal and, on an iCloud-optimized library, re-downloads the original —
// so it can outlast even the hard abort. While the per-fire cap was 3, at most 3 could be in that
// state; at the foreground width of 16 a background fire could pin sixteen non-abortable downloads
// open past the end of its window and starve the phases that follow it. And a worker parked on the
// mutex is the one place a deadline/cancel cannot reach it — sizing the pool to the mutex removes
// the queue rather than policing it.
//
// Costs little: staging, and therefore every transfer, was already serialised four at a time, so the
// wider pool only bought deeper hash pipelining ahead of a bound that has not moved.
const BACKGROUND_UPLOAD_PIPELINE_CONCURRENCY = 4

// listRemote unwraps every listed file once for its pre-sort pass; deltas() needs
// the same unwrap again for every matched path. Cache the result per file object
// so the diff loop reuses it instead of re-unwrapping O(n) times — entries die
// with the listing objects.
const remoteFileMetaCache = new WeakMap<object, UnwrapFileMetaResult>()

function remoteMeta(remoteFile: RemoteFile): UnwrapFileMetaResult["meta"] {
	return (remoteFileMetaCache.get(remoteFile.file) ?? unwrapFileMeta(remoteFile.file)).meta
}

/** The remote file's full name as listed, lowercased. Under conversion or Compress its tree key differs. */
function remoteFilePath(remoteFile: RemoteFile): string {
	return rawRemoteTreePath(remoteFile.path).toLowerCase()
}

const NO_REMOTE_CONTENT_HASHES: ReadonlySet<string> = new Set()

// directory -> content size -> BLAKE3 hashes, raw until the bucket is first looked up.
type RemoteContentHashIndex = Map<string, Map<number, ArrayBuffer[] | Set<string>>>

/**
 * Remote content hashes for each directory, grouped by the SIZE of the content they belong to.
 *
 * Built from the listing ALREADY in memory — no request, no file read, no hashing — and reusing the
 * unwrap the listing pass performed, so this costs one walk over a tree that was fetched anyway.
 *
 * Grouping by size is what lets the caller decide whether hashing is worth it at all: equal hashes
 * imply equal length, so a local file whose size matches nothing here cannot match anything here,
 * and the full-file read can be skipped outright. It is only ever used in that direction — size
 * never decides that two files ARE the same, which would silently drop a re-encode that happened to
 * preserve the byte count. The skip decision remains entirely the hash's.
 *
 * `size` is safe to compare against a local file's length: the SDK accumulates it over the same
 * plaintext stream that feeds the hasher (`confirm_upload_callback(hash, self.written)`), before
 * encryption.
 *
 * Files uploaded before the SDK started recording a hash carry none, so they are simply absent
 * here. That is the safe direction: an absent hash can only fail to cancel an upload, never cancel
 * one it should not have.
 */
function buildRemoteContentHashIndex(tree: RemoteTree): RemoteContentHashIndex {
	const index: RemoteContentHashIndex = new Map()

	for (const path in tree) {
		const entry = tree[path]

		if (!entry) {
			continue
		}

		const meta = remoteMeta(entry)

		if (!meta?.hash) {
			continue
		}

		const directory = parentTreePath(path)
		let bySize = index.get(directory)

		if (!bySize) {
			bySize = new Map()

			index.set(directory, bySize)
		}

		const size = Number(meta.size)
		const hashes = bySize.get(size)

		// Raw until first lookup (see remoteContentHashBucket): only the buckets a delta actually asks
		// about pay the hex encoding. The buffers are uniffi's own copies, already held by the listing.
		if (Array.isArray(hashes)) {
			hashes.push(meta.hash)
		} else {
			bySize.set(size, [meta.hash])
		}
	}

	return index
}

// Hex-encodes a bucket once, on first lookup, and keeps the Set in its place.
function remoteContentHashBucket(index: RemoteContentHashIndex, directory: string, size: number): ReadonlySet<string> {
	const bySize = index.get(directory)
	const bucket = bySize?.get(size)

	if (!bySize || !bucket) {
		return NO_REMOTE_CONTENT_HASHES
	}

	if (!Array.isArray(bucket)) {
		return bucket
	}

	const hexes = new Set(bucket.map(blake3ToHex))

	bySize.set(size, hexes)

	return hexes
}

// Both of these scale with library size and are the two pre-upload phases that hold the JS thread —
// the shape behind "app freezes for a long time after startup" on a 30k-asset camera roll, which no
// local test account reproduces. Production persists warn/error only, so a debug-level timing never
// reaches the log export that would show it; past these thresholds the phase escalates to a persisted
// warn instead. Sized for a large-but-healthy library so an ordinary sync writes nothing to disk.
// Same escalation shape as thumbnails.restore / setup's timed().
const SLOW_LEDGER_WARN_MS = 2000
const SLOW_LISTING_WARN_MS = 10000
const SLOW_PIPELINE_WARN_HASHES = 500

/**
 * Hash of the file at `uri`, computed OFF the JS thread.
 *
 * expo-file-system's `File.md5` is a synchronous property: both platforms stream the whole file
 * inside a JSI getter, so the JS thread is blocked for the length of every hash. That is the cost
 * that dominates a first sync (or a ledger rebuild) of a large library — thousands of full-file
 * reads, each one a frame-stopper. This streams natively with the same bounded memory but off the
 * JS thread, so awaiting it leaves the thread free throughout.
 *
 * Byte-compatible with the blob-util MD5 it replaces, which is the load-bearing part: both emit
 * lowercase hex, and that md5 IS the persisted dedup shield key, so every existing ledger entry
 * stays valid and no one re-uploads their library.
 *
 * Unlike blob-util this takes the pass's abort signal, so cancelling a sync no longer has to wait
 * out a multi-gigabyte video mid-hash.
 *
 * The path is normalised to a properly-encoded `file://` URI, and the encoding is load-bearing on
 * iOS. Handed a BARE path, the native takes its fallback branch and applies `removingPercentEncoding`
 * — a SECOND decode on top of ours — so an asset whose real name contains a literal `%XX` (the class
 * the tree-key composition already guards) resolves to a different name and ENOENTs on every pass,
 * permanently. Handed a `file://` URI it takes `URL(string:).path` instead, which decodes exactly
 * once; Android's `Uri.getPath()` likewise. blob-util decoded on neither platform, which is why the
 * previous call site passed the bare path.
 */
async function hashAsset(uri: string, algorithm: "MD5" | "BLAKE3", signal?: AbortSignal): Promise<string> {
	const result = await run(async () => {
		return await fileHash(normalizeFilePathForExpo(uri), {
			algorithm,
			signal
		})
	})

	if (!result.success || !result.data) {
		// blob-util REJECTS (ENOENT/EREAD) where the expo property returned a falsy value. Both mean
		// the same thing to the pipeline, so keep throwing the localized message the call site always
		// threw — but log the real reason first, or switching to a rejecting API would cost us the
		// diagnostics the old falsy check never had.
		// Cancellation is not a failure. The hasher is abortable now, so cancel() rejects every hash
		// in flight — without this a single cancel writes one persisted warn per pipeline worker.
		if (signal?.aborted !== true) {
			logger.warn("cameraUpload", "Asset hash failed", {
				algorithm,
				error: result.success ? "empty hash" : result.error
			})
		}

		throw new Error(i18n.t("camera_upload_processing_failed"))
	}

	return result.data
}

// Formats that can hold an animation, which a re-encode to JPEG would reduce to one frame. WebP is also
// compressed already.
const ANIMATED_EXTENSIONS: ReadonlySet<string> = new Set([".gif", ".apng", ".webp"])

class CameraUpload {
	private globalAbortController = new AbortController()
	private syncing: boolean = false
	// The pass that took the in-flight slot last, and the one that turned the store's syncing flag on last.
	// cancel() frees the slot while the cancelled pass is still unwinding, so a pass clears only what no
	// successor has taken over. Two owners: a successor can end before it ever touches the store.
	private slotOwner: object | null = null
	private indicatorOwner: object | null = null
	// Timestamp of the last completed FOREGROUND pass, for the min-interval coalescing gate.
	// Only stamped after a pass reaches the upload pipeline (not on early skips) so a sync that
	// bailed (offline/disabled) never suppresses a retry once conditions improve.
	private lastCompletedAt: number = 0
	// Whether the in-flight pass is a budgeted BACKGROUND pass (deadline-bounded), and whether a
	// foreground sync arrived and was dropped by the in-flight guard while one was running — so the
	// background pass can re-fire a full foreground pass on completion instead of silently swallowing it.
	private syncingBackground: boolean = false
	private foregroundRerunRequested: boolean = false
	// stagingMutex(4): bounds how many deltas may stage their asset bytes in filen-tmp
	// concurrently (copy → optional compress → upload → deferred cleanup). The SDK already
	// bounds network/memory concurrency internally; this bounds app-side DISK usage so a
	// large pending set cannot stage the whole camera roll at once.
	private readonly stagingMutex = new Semaphore(4)
	private readonly uploadFailures = new Map<string, number>()
	public readonly secureStoreKey: string = `cameraUploadConfig:v${VERSION}`

	private readonly ensureParentDirectoryExistsCache = new Map<
		string,
		{
			value: AnyNormalDir
			expires: number
		}
	>()

	// Dedupes concurrent createDir calls for the same parent before the TTL cache above
	// populates: the first caller creates the promise, the rest await it. Entries remove
	// themselves once settled, so a failed createDir can be retried.
	private readonly ensureParentDirectoryExistsInFlight = new InFlight<string, AnyNormalDir>()

	public constructor() {
		secureStore.subscribeKey(this.secureStoreKey, () => {
			this.ensureParentDirectoryExistsCache.clear()

			this.cancel()
		})
	}

	private resyncTimer: ReturnType<typeof setTimeout> | null = null

	private scheduleResync(): void {
		if (this.resyncTimer !== null) {
			clearTimeout(this.resyncTimer)
		}

		this.resyncTimer = setTimeout(() => {
			this.resyncTimer = null

			this.sync().catch(e => logger.warn("cameraUpload", "Sync after a stopped pass failed", { error: e }))
		}, POWER_RESYNC_DELAY_MS)
	}

	public cancel(): void {
		if (this.resyncTimer !== null) {
			clearTimeout(this.resyncTimer)

			this.resyncTimer = null
		}

		this.globalAbortController.abort()
		this.globalAbortController = new AbortController()
		this.syncing = false
		this.syncingBackground = false
		this.foregroundRerunRequested = false
		this.uploadFailures.clear()

		// Drop the min-interval stamp. cancel() fires on a config change (album/destination/
		// enable toggled — which invalidates any prior completion, so the next sync must run promptly)
		// and on teardown/deadline. A reconnect flood drives sync() directly and never calls cancel(),
		// so the coalescing gate stays intact for the case it targets.
		this.lastCompletedAt = 0

		useCameraUploadStore.getState().clearSkippedAssets()
	}

	/**
	 * Aborts the in-flight pass only if it is a budgeted BACKGROUND pass; for the background task's
	 * deadline and expiration. cancel() would abort whatever runs, which by then can be a foreground pass
	 * the user started by opening the app, and would also wipe state that has nothing to do with the
	 * deadline (failure counts, skipped assets, the queued foreground re-run).
	 *
	 * `syncing` stays as it is: the aborted pass clears it when it unwinds, so no new pass can start
	 * alongside it, and its deferred foreground re-run then serves a foreground request it absorbed.
	 */
	public cancelBackground(): void {
		if (!this.syncingBackground) {
			return
		}

		this.globalAbortController.abort()
		this.globalAbortController = new AbortController()
	}

	// A permanently-skipped asset (one that burned MAX_UPLOAD_FAILURES) is otherwise dropped
	// forever — the upload-pipeline skip guard keys on `uploadFailures >= MAX_UPLOAD_FAILURES`, so it
	// never retries on future syncs unless the count is reset. Retrying CLEARS the skip: drop the
	// asset's failure count so the guard no longer fires, remove it from the surfaced skipped list,
	// then kick a manual sync (fire-and-forget — this lib is silent, UX belongs to the caller).
	public retrySkippedAsset(assetId: string): void {
		this.uploadFailures.delete(assetId)

		useCameraUploadStore.getState().removeSkippedAsset(assetId)

		void this.sync({ manual: true }).catch(err =>
			logger.warn("cameraUpload", "Sync after retrying skipped asset failed", { assetId, error: err })
		)
	}

	// Retry every permanently-skipped asset at once. Clear the whole failure-count map (so no
	// asset is still over the cap) and the surfaced skipped list, then kick a manual sync.
	public retryAllSkippedAssets(): void {
		this.uploadFailures.clear()

		useCameraUploadStore.getState().clearSkippedAssets()

		void this.sync({ manual: true }).catch(err =>
			logger.warn("cameraUpload", "Sync after retrying all skipped assets failed", { error: err })
		)
	}

	/** `shouldSkip` (see renderAndSave) returns the file unchanged: the caller asked to stop. */
	private async compress(file: FileSystem.File, shouldSkip?: () => boolean): Promise<FileSystem.File> {
		const extname = FileSystem.Paths.extname(file.uri).toLowerCase()

		if (!EXPO_IMAGE_MANIPULATOR_SUPPORTED_EXTENSIONS.has(extname) || ANIMATED_EXTENSIONS.has(extname)) {
			return file
		}

		// Guard: only compress files within the app's cache directory to prevent
		// processing arbitrary paths if this method is ever called with an unexpected input.
		if (!file.uri.startsWith(FileSystem.Paths.cache.uri)) {
			throw new Error(`compress() called on file outside cache directory: ${file.uri}`)
		}

		const result = await renderAndSave(
			normalizeFilePathForExpo(file.uri),
			{
				compress: 0.8,
				format: ImageManipulator.SaveFormat.JPEG
			},
			undefined,
			shouldSkip
		)

		if (result === null) {
			return file
		}

		const manipulatedFile = new FileSystem.File(result.uri)

		if (!manipulatedFile.exists) {
			throw new Error(i18n.t("camera_upload_processing_failed"))
		}

		if (!manipulatedFile.size || !file.size || manipulatedFile.size >= file.size) {
			if (manipulatedFile.exists) {
				manipulatedFile.delete()
			}

			return file
		}

		// Carry the original's EXIF/XMP into the compressed JPEG (native, no pixel re-encode,
		// orientation neutralized) BEFORE `file` is overwritten below — `file` is still the
		// original source here, `manipulatedFile` the compressed output. Best-effort: runs off
		// the JS/UI thread and is background-task-safe (atomic replace + fail-open), so on any
		// failure `manipulatedFile` stays the plain compressed file.
		try {
			await transplantMetadata(file.uri, manipulatedFile.uri)
		} catch (e) {
			logger.warn("cameraUpload", "Metadata transplant after compression failed, keeping compressed file", { error: e })
		}

		// The destination is the tmp staging file, which ALWAYS exists by construction
		// (the asset was copied into it before compress() was called). Native move throws
		// when the destination exists unless overwrite is requested. Both live under the
		// cache dir, so this is a rename rather than a second full write. After the move
		// `manipulatedFile` points at `file`'s path, so it must not be deleted.
		await manipulatedFile.move(file, {
			overwrite: true
		})

		// Correct the extension to .jpg since the content is now JPEG.
		// File.move() updates the uri property in place.
		if (extname !== ".jpg" && extname !== ".jpeg") {
			const newFile = new FileSystem.File(file.uri.replace(/\.[^.]+$/, ".jpg"))

			await file.move(newFile)

			return newFile
		}

		return file
	}

	private async listLocal({
		config,
		convertHeic,
		signal,
		background,
		remote
	}: {
		config: Config
		convertHeic: boolean
		signal: AbortSignal
		/** Background passes keep the hash ledger out of memory (see sync()). */
		background: boolean
		/** The destination listing running alongside: tells displaced collision groups and foreign base keys. */
		remote?: Promise<RemoteListing>
	}): Promise<LocalListing> {
		let tree: LocalTree = {}
		// Set when any album query or asset-info fetch fails, or the listing is aborted: the
		// tree is then known-incomplete and its absences must not be treated as "asset gone
		// from device" by the md5-cache pruning.
		let degraded = false

		// Defense-in-depth: config persistence is Set-backed in the album-selection UI,
		// but dedupe here too so a legacy / hand-edited config can't race two iterations
		// into the same tree slot.
		const selectedIds = [...new Set(config.albumIds)]

		if (selectedIds.length === 0) {
			return {
				tree,
				degraded
			}
		}

		// Resolve every device album's (id, title) in one call so selected ids map to
		// their titles. includeSmartAlbums so a selected smart album resolves too. A
		// failure here aborts the whole sync (caller decides): if we can't enumerate
		// albums we can't name folders, so we fail loudly rather than silently drop
		// selected albums. A selected id no longer on the device (album deleted in Photos
		// but still in our config) is skipped below; the next sync heals when the UI
		// re-saves the selection.
		const deviceAlbumTitleById = new Map<string, string>()

		for (const album of await MediaLibraryLegacy.getAlbumsAsync({ includeSmartAlbums: true })) {
			deviceAlbumTitleById.set(album.id, album.title)
		}

		const folderTitleByAlbumId = new Map<string, string>()

		for (const id of selectedIds) {
			const deviceAlbumTitle = deviceAlbumTitleById.get(id)

			if (deviceAlbumTitle === undefined) {
				continue
			}

			// Folder = the album's (trimmed) title; same-titled albums deliberately share
			// one folder (legacy-compatible — see albumFolderTitle). Empty-after-trim
			// titles can't form a valid segment and are skipped. The canonical pass maps
			// titles the SDK would reject (e.g. "2024: Japan") into their encoded remote
			// form — used for BOTH createDir and the local tree keys, so the folder the
			// listing returns reproduces the keys byte-for-byte (see canonicalRemoteName).
			const rawFolderTitle = albumFolderTitle(deviceAlbumTitle)
			const folderTitle = rawFolderTitle === null ? null : canonicalRemoteName(rawFolderTitle)

			if (folderTitle === null) {
				logger.warn("cameraUpload", "Skipping selected album: title is empty or has no valid remote name", {
					albumId: id,
					hadTitle: rawFolderTitle !== null
				})

				continue
			}

			folderTitleByAlbumId.set(id, folderTitle)
		}

		// Enumeration failures must not vanish silently: an asset with unusable metadata (or
		// a whole album whose query fails) would otherwise be permanently excluded from backup
		// with zero signal. Each failure below is surfaced once per sync pass into the same
		// error store the cameraUploadErrors screen reads, while the failing entry is still
		// (correctly) excluded from the tree. The set dedupes assets that belong to several
		// selected albums.
		const reportedFailedAssetIds = new Set<string>()

		const albumEntries = Array.from(folderTitleByAlbumId.entries())
		const albumResults = await Promise.allSettled(
			albumEntries.map(async ([id, folderTitle]) => {
				// Phase 1: one bulk metadata query per album, filtered at the MediaStore level
				// (includeVideos/afterActivation discard rows natively). exeForMetadata maps
				// cursor rows straight to plain records — no per-asset native round trips and
				// no Asset shared objects created or held across the sync. The previous
				// per-asset getter pipeline called into thousands of Asset shared objects
				// while other albums' results were still being registered, racing expo's
				// shared-object registry (unsynchronized lookups on the modules thread vs
				// synchronized add/GC-delete on the JS thread) and spuriously failing with
				// "Cannot use shared object that was already released" (issue #40). The
				// plain-record path removes both sides of that race.
				const buildQuery = (activationField: MediaLibrary.AssetField) => {
					let query = new MediaLibrary.Query().album(new MediaLibrary.Album(id))

					if (!config.includeVideos) {
						query = query.within(MediaLibrary.AssetField.MEDIA_TYPE, [MediaLibrary.MediaType.IMAGE])
					} else {
						query = query.within(MediaLibrary.AssetField.MEDIA_TYPE, [
							MediaLibrary.MediaType.IMAGE,
							MediaLibrary.MediaType.VIDEO
						])
					}

					if (config.afterActivation) {
						// Values are milliseconds for both fields; expo converts MODIFICATION_TIME
						// to MediaStore's seconds natively.
						query = query.gte(activationField, config.activationTimestamp)
					}

					return query
				}

				// Android leaves DATE_TAKEN (creationTime) NULL or 0 for media without an EXIF capture
				// date (received or downloaded images; expo maps 0 to null), and neither passes the
				// creation-time filter, so those assets would never be listed. A second query catches
				// them by modification time, keeping only rows without a creation time; the effective
				// creation time of such an asset IS its modification time (effectiveCreationTimestamp),
				// so the cutoff stays one rule. By design that includes old undated media copied onto
				// the device after activation. iOS always stamps a creation date: no second query.
				// Settled into a value so a failure cannot reject unobserved while the first query runs.
				const undatedQuery =
					config.afterActivation && Platform.OS === "android"
						? withReleasedSharedObjectRetry(() => buildQuery(MediaLibrary.AssetField.MODIFICATION_TIME).exeForMetadata()).then(
								rows => ({
									rows,
									error: null
								}),
								(error: unknown) => ({
									rows: null,
									error
								})
							)
						: null

				// The chain is rebuilt inside the retry so a retried attempt starts from fresh
				// shared objects (constructors and builder calls are synchronous — race-free).
				const metadata = await withReleasedSharedObjectRetry(() =>
					buildQuery(MediaLibrary.AssetField.CREATION_TIME).exeForMetadata()
				)

				if (signal.aborted) {
					degraded = true

					return
				}

				if (undatedQuery) {
					const undated = await undatedQuery

					if (signal.aborted) {
						degraded = true

						return
					}

					if (undated.rows === null) {
						// Keep the dated rows; the listing is known-incomplete, surfaced like a failed album query.
						degraded = true

						logger.error("cameraUpload", "Album undated assets query failed", {
							albumId: id,
							albumTitle: folderTitle,
							error: undated.error
						})

						useCameraUploadStore.getState().addError({
							error: new Error(
								i18n.t("camera_upload_album_listing_failed", {
									album: folderTitle
								})
							)
						})
					} else {
						// Disjoint by construction (creationTime null vs non-null); merged by id defensively.
						let seenIds: Set<string> | null = null

						for (const row of undated.rows) {
							if (row.creationTime !== null) {
								continue
							}

							seenIds ??= new Set(metadata.map(entry => entry.id))

							if (seenIds.has(row.id)) {
								continue
							}

							seenIds.add(row.id)
							metadata.push(row)
						}
					}
				}

				// Single pass over the records, precomputing each entry's floored-seconds
				// sort key once — the comparator below otherwise recomputes it O(n log n)
				// times. A record without a usable filename cannot form a tree path:
				// surface it once per pass into the error store (enumeration exclusions
				// must never be silent), then keep it out of the tree below.
				const infos: {
					info: LocalFile["info"]
					sortSec: number
				}[] = []

				for (const entry of metadata) {
					// Canonicalize at the single ingestion point: the upload name, the local
					// tree key, and the remote listing key must all derive from this exact
					// string (see canonicalRemoteName). A name the SDK rejects (Android
					// MediaStore allows ":" etc.) is mapped to its encoded remote form here;
					// clean names pass through byte-identical, keeping existing dedup keys.
					// A null (no name, or no valid remote name derivable) joins the existing
					// missing-filename error surface — excluded from the tree, never silent.
					const filename = entry.filename === null || entry.filename.length === 0 ? null : canonicalRemoteName(entry.filename)

					if (filename === null) {
						degraded = true

						if (reportedFailedAssetIds.has(entry.id)) {
							continue
						}

						reportedFailedAssetIds.add(entry.id)

						logger.error("cameraUpload", "Asset filename missing or has no valid remote name", {
							assetId: entry.id,
							albumId: id,
							hadFilename: entry.filename !== null && entry.filename.length > 0
						})

						useCameraUploadStore.getState().addError({
							error: new Error(i18n.t("camera_upload_asset_filename_missing")),
							assetId: entry.id
						})

						continue
					}

					const info: LocalFile["info"] = {
						id: entry.id,
						filename,
						creationTime: entry.creationTime,
						modificationTime: entry.modificationTime,
						mediaType: entry.mediaType
					}

					infos.push({
						info,
						sortSec: Math.floor(effectiveCreationTimestamp(info) / 1000)
					})
				}

				// Phase 2: sort by effective creation timestamp ascending before building the
				// tree. On iOS, asset filenames cycle (IMG_0001 … IMG_9999 → IMG_0001 …), so
				// multiple assets can share the same filename. Because getInfo() resolves in
				// non-deterministic order, building the tree directly inside Promise.all
				// produces a different winner for the base path slot on each run, causing
				// re-uploads on every sync. Sorting first ensures the oldest asset always wins
				// the base slot and newer duplicates consistently receive a collision suffix –
				// stable across runs. Filename is used as tiebreaker so both local and remote
				// trees resolve equal timestamps in the same order.
				//
				// Timestamps are floored to seconds before comparison so that sub-second
				// rounding differences and network round-trips do not produce different
				// orderings across syncs. effectiveCreationTimestamp
				// (creationTime ?? modificationTime ?? 0) is the ONE rule shared by this
				// sort, the collision suffix AND the upload's `created` parameter.
				//
				// CAVEAT: camera uploads run with EXIF-override ON (transferCore
				// passes noExif:false/noExifOverride:false), so the SDK lets EXIF win and the
				// remote `meta.created` can diverge from this effectiveCreationTimestamp by the
				// WHOLE timezone offset (an EXIF time without an offset is read in the device's
				// current zone, not the photo's), not just sub-seconds — the remote sort is therefore only APPROXIMATELY this ordering.
				// Dedup does NOT depend on the orders matching: the tree key is purely
				// path/name-derived (created never enters it for non-colliding files), and a
				// colliding member bakes its floored-seconds suffix into the uploaded NAME, so
				// the remote key is re-derived from that stored name (see the collision block
				// below), not from `meta.created`.
				infos.sort((a, b) => {
					const timeDiff = a.sortSec - b.sortSec

					if (timeDiff !== 0) {
						return timeDiff
					}

					return fastLocaleCompare(a.info.filename, b.info.filename)
				})

				return {
					folderTitle,
					infos
				}
			})
		)

		// Surface per-album enumeration failures: a whole album whose query rejected is
		// absent from the tree this pass, which must not stay invisible. The album title
		// identifies the failing album in the recorded entry (album entries are unique per
		// pass, so this is naturally one entry per failing album per sync).
		for (let index = 0; index < albumResults.length; index++) {
			const result = albumResults[index]
			const entry = albumEntries[index]

			if (!result || result.status !== "rejected" || !entry || signal.aborted) {
				continue
			}

			degraded = true

			logger.error("cameraUpload", "Album assets query failed", { albumId: entry[0], albumTitle: entry[1], error: result.reason })

			useCameraUploadStore.getState().addError({
				error: new Error(
					i18n.t("camera_upload_album_listing_failed", {
						album: entry[1]
					})
				)
			})
		}

		// Phase 3: build the tree sequentially — albums in selection order, each album's assets in
		// their Phase 2 order — so collision resolution is deterministic.
		const slotted: {
			info: LocalFile["info"]
			sortSec: number
			originalPath: string
			basePath: string
		}[] = []
		// Base key → the first asset at it; a second asset there makes both contested.
		const firstAtBase = new Map<string, number>()
		let contested: Set<number> | null = null
		// Same-titled albums share one folder (tree keys are lowercased, so titles differing only in
		// case do too): an asset in two of them is ONE file there, not a collision with itself. Tracked
		// only when a title repeats.
		const fulfilledTitles = albumResults.flatMap(result =>
			result.status === "fulfilled" && result.value ? [result.value.folderTitle.toLowerCase()] : []
		)
		const seenInSharedFolder = new Set(fulfilledTitles).size === fulfilledTitles.length ? null : new Set<string>()

		for (const result of albumResults) {
			if (result.status !== "fulfilled" || !result.value) {
				continue
			}

			const { folderTitle, infos } = result.value

			for (const { info, sortSec } of infos) {
				if (seenInSharedFolder !== null) {
					const key = `${folderTitle.toLowerCase()}/${info.id}`

					if (seenInSharedFolder.has(key)) {
						continue
					}

					seenInSharedFolder.add(key)
				}

				// Keys are composed from RAW segments (plain "/" joins) — Paths.join
				// percent-ENCODES segments and normalizeFilePathForSdk percent-DECODES
				// them, corrupting literal %XX sequences in real filenames (the eternal
				// re-upload class). For names without decodable %XX the composed key is
				// byte-identical to the previous pipeline's output.
				const originalPath = composeLocalTreePath({ folderTitle, filename: info.filename })
				// HEIC/compress: the upload may rewrite the extension — compress to .jpg when smaller
				// (unpredictable ⇒ extension-agnostic key), convertHeic .heic → .jpg
				// (deterministic ⇒ key NORMALIZED to the post-conversion name). dedupTreeKey
				// applies the SAME transform here and on the remote side so the
				// tree key (and any collision-resolved key) stays symmetric for one physical asset.
				const basePath = dedupTreeKey({ path: originalPath.toLowerCase(), compress: config.compress, convertHeic })
				const index = slotted.length
				const first = firstAtBase.get(basePath)

				slotted.push({
					info,
					sortSec,
					originalPath,
					basePath
				})

				if (first === undefined) {
					firstAtBase.set(basePath, index)
				} else {
					contested ??= new Set()

					contested.add(first)
					contested.add(index)
				}
			}
		}

		// Sticky slots. Sort order alone decides who gets a contested slot, so an asset that joins a
		// collision group late (an older same-named photo appearing after the fact) would take the base
		// slot from the asset already uploaded there and push it to a suffixed name: that asset uploads a
		// second time wherever the destination check cannot match re-encoded bytes, and the newcomer, now
		// keyed to the other asset's remote file, is never uploaded at all. So an asset whose shield entry
		// records one of its own slots keeps that slot, and everyone else resolves around it.
		//
		// The tree is first built in plain sort order. Only a collision group with a member whose key is
		// then ABSENT from the destination can have been displaced, so only such groups (plus any asset
		// whose base key is one of their members' suffixed slots) have their entries read, once the
		// destination listing is in, and the tree is rebuilt only if a claim moves something. Only
		// possibly-displaced groups are read, foreground or background; some stay so and are re-read each
		// pass (a group resolved by a claim, members deleted remotely with mirror off, failing uploads,
		// same-name-and-second members), bounded by their size. Legacy entries (no paths) record nothing
		// and keep plain sort order; a failed read keeps plain sort order for the pass (marked degraded).
		const claimedSlotByIndex = new Map<number, RecordedSlot>()
		const claimantBySlot = new Map<string, number>()
		const itemAt = (index: number) => slotted[index] as (typeof slotted)[number]
		const settings: KeySettings = {
			compress: config.compress,
			convertHeic
		}
		const slotsOf = (index: number) => {
			const item = itemAt(index)

			return collisionSlots({
				path: item.basePath,
				name: item.info.filename,
				sortSec: item.sortSec,
				...settings
			})
		}
		// Claims the first slot of `index`'s own that the entry records. `suffixedOnly` skips the base
		// slot and any slot that is another asset's base key.
		const claim = (index: number, recorded: Iterable<RecordedSlot>, suffixedOnly: boolean): boolean => {
			for (const slot of recorded) {
				if (suffixedOnly) {
					const baseOwner = firstAtBase.get(slot.path)

					if (slot.suffix === "" || (baseOwner !== undefined && baseOwner !== index)) {
						continue
					}
				}

				if (!claimantBySlot.has(slot.path)) {
					claimantBySlot.set(slot.path, index)
					claimedSlotByIndex.set(index, slot)

					return true
				}
			}

			return false
		}

		// A group that shrank to one asset: on a foreground pass (ledger in memory, no read) an asset
		// whose entry records a suffixed slot of its own but NOT its base keeps that slot. A recorded base
		// always wins, as plain placement has it. Background passes leave such an asset at its base and
		// rely on the gates' own-slot rule (recordedOwnSlot), which keeps it off any other file.
		if (!background) {
			for (let index = 0; index < slotted.length; index++) {
				if (contested?.has(index)) {
					continue
				}

				const item = itemAt(index)
				const paths = recordedHashEntryPaths(cameraUploadState.getHashSync(item.info.id))

				if (paths === undefined || paths.includes(item.basePath)) {
					continue
				}

				// Most often a base slot keyed under other settings, for every photo backed up before the switch.
				if (!recordsSuffixedSlot(paths, stripFilenameExtension(item.originalPath.toLowerCase()))) {
					continue
				}

				const recorded = [...recordedSlotsOf(paths, item, settings)]

				if (!recorded.some(slot => slot.suffix === "")) {
					claim(index, recorded, true)
				}
			}
		}

		// Assets whose base key holds a different photo remotely: they resolve around it.
		const foreignBase = new Set<number>()
		const placedPathByIndex: (string | undefined)[] = []
		const build = (): LocalTree => {
			const built: LocalTree = {}

			for (let index = 0; index < slotted.length; index++) {
				const item = itemAt(index)
				const isForeignBase = foreignBase.has(index)
				// Taken: occupied, held for another asset by its shield entry, or by a different photo remotely.
				const isTaken = (slot: string) =>
					built[slot] !== undefined ||
					(claimantBySlot.get(slot) ?? index) !== index ||
					(isForeignBase && slot === item.basePath)
				const claimed = claimedSlotByIndex.get(index)

				// The collision identity is the seconds-floored creation timestamp
				// (effectiveCreationTimestamp; sortSec IS that value, floored once during the
				// pre-sort pass) — no per-asset file read at listing time. The suffix is
				// baked into the uploaded filename, so the remote collision key is
				// re-derived from the STORED name, which encodes this floored-seconds value
				// verbatim. It does NOT rely on the remote `meta.created` matching: under
				// EXIF-override that value can diverge from
				// effectiveCreationTimestamp by the whole timezone offset.
				const slot =
					claimed !== undefined && built[claimed.path] === undefined
						? claimed
						: !isTaken(item.basePath)
							? {
									path: item.basePath,
									suffix: ""
								}
							: resolveCollisionSlot({
									tree: built,
									isTaken,
									path: item.basePath,
									name: item.info.filename,
									sortSec: item.sortSec,
									compress: config.compress,
									convertHeic
								})

				placedPathByIndex[index] = slot?.path

				if (slot === null) {
					continue
				}

				// The suffix the slot carries ("" = base slot, plain name) is reproduced in the
				// uploaded filename so the remote listing reproduces this key.
				const localFile: LocalFile = {
					info: item.info,
					path: slot.path,
					originalPath: item.originalPath,
					collisionSuffix: slot.suffix
				}

				if (isForeignBase) {
					localFile.foreignBasePath = item.basePath
				}

				built[slot.path] = localFile
			}

			return built
		}

		tree = build()

		if (slotted.length > 0 && remote !== undefined && !signal.aborted) {
			const remoteTree = (await remote).tree
			const groups = new Map<string, number[]>()

			for (const index of contested ?? []) {
				const basePath = itemAt(index).basePath
				const members = groups.get(basePath)

				if (members) {
					members.push(index)
				} else {
					groups.set(basePath, [index])
				}
			}

			const selected = new Set<number>()

			for (const members of groups.values()) {
				if (members.some(index => remoteTree[placedPathByIndex[index] ?? ""] === undefined)) {
					for (const index of members) {
						selected.add(index)
					}
				}
			}

			if (selected.size > 0) {
				for (const index of [...selected]) {
					for (const slot of slotsOf(index)) {
						const other = slot.suffix === "" ? undefined : firstAtBase.get(slot.path)

						if (other !== undefined) {
							selected.add(other)
						}
					}
				}

				const indices = [...selected].sort((a, b) => a - b)
				const { entries, failed } = await cameraUploadState.getHashManyChecked(indices.map(index => itemAt(index).info.id))

				if (failed) {
					degraded = true

					logger.warn("cameraUpload", "Shield read for colliding assets failed; resolving them by sort order this pass", {
						assets: indices.length
					})
				} else {
					let moved = false
					// Two entries can record one base slot of which the destination holds a single file. The asset
					// whose times that file carries claims first, so the other uploads. Either time can differ for
					// the right asset: viewing a photo on iOS changes its local modification time, and the upload
					// prefers the photo's EXIF times to the library's.
					const timesAtBase = new Map<number, number>()

					for (const index of indices) {
						const { basePath, info, sortSec } = itemAt(index)
						const remoteFile = remoteTree[basePath]
						const meta = remoteFile === undefined ? undefined : remoteMeta(remoteFile)
						const createdMatches = meta?.created != null && Math.floor(Number(meta.created) / 1000) === sortSec
						const modifiedMatches =
							meta?.modified != null &&
							normalizeModificationTimestampForComparison(Number(meta.modified)) ===
								normalizeModificationTimestampForComparison(info.modificationTime ?? effectiveCreationTimestamp(info))

						timesAtBase.set(index, Number(createdMatches) + Number(modifiedMatches))
					}

					indices.sort((a, b) => (timesAtBase.get(b) ?? 0) - (timesAtBase.get(a) ?? 0))

					for (const index of indices) {
						const item = itemAt(index)
						const paths = recordedHashEntryPaths(entries.get(item.info.id))

						if (
							paths !== undefined &&
							!claimedSlotByIndex.has(index) &&
							claim(index, recordedSlotsOf(paths, item, settings), false)
						) {
							moved ||= claimedSlotByIndex.get(index)?.path !== placedPathByIndex[index]
						}
					}

					if (moved) {
						tree = build()
					}
				}
			}

			// A remote file at an asset's base key is taken for its backup by name alone, but camera names
			// restart and wrap, and several devices share a destination. Where both times say it is another
			// photo and no entry of the asset records the key, the asset takes a suffixed slot of its own, as
			// two such photos on one device do: under the plain name it would replace the other photo, or, if
			// it is the older one, never be uploaded. A slot already in the destination counts as backed up.
			// Entries are read for time mismatches only, in one batch. A key recorded under other settings can
			// stand for another file than the one there now (IMG_1.heic once converted: the key of IMG_1.jpg), so
			// it is the file itself the entry has to record.
			const isForeign = (index: number): boolean => {
				const item = itemAt(index)
				const remoteFile = remoteTree[item.basePath]

				return remoteFile !== undefined && looksLikeDifferentPhoto(item.info, remoteMeta(remoteFile))
			}
			const suspects = new Set<number>()

			for (let index = 0; index < slotted.length; index++) {
				const basePath = itemAt(index).basePath

				if (placedPathByIndex[index] !== basePath || !isForeign(index)) {
					continue
				}

				const claimed = claimedSlotByIndex.get(index)

				if (claimed !== undefined && recordsRemoteFile([claimed.recordedPath], remoteFilePath(remoteTree[basePath] as RemoteFile))) {
					continue
				}

				suspects.add(index)

				// Whoever leaves the base frees it for the rest of its group.
				for (const member of groups.get(basePath) ?? []) {
					if (isForeign(member)) {
						suspects.add(member)
					}
				}
			}

			if (suspects.size > 0) {
				const items = [...suspects].map(index => ({ index, item: itemAt(index) }))
				// Both key generations, as everywhere the ledger is read.
				const { entries, failed } = await cameraUploadState.getHashManyChecked([
					...items.map(({ item }) => item.info.id),
					...items.map(({ item }) => item.basePath)
				])

				if (failed) {
					degraded = true

					logger.warn("cameraUpload", "Shield read for assets whose remote file looks different failed; not uploading them this pass", {
						assets: items.length
					})
				}

				for (const { index, item } of items) {
					if (failed) {
						const placed = tree[item.basePath]

						if (placed?.info === item.info) {
							placed.unverified = true
						}

						continue
					}

					const entry = entries.get(item.info.id) ?? entries.get(item.basePath)
					const paths = recordedHashEntryPaths(entry)

					if (entry !== undefined && paths === undefined) {
						continue
					}

					if (paths !== undefined && recordsRemoteFile(paths, remoteFilePath(remoteTree[item.basePath] as RemoteFile))) {
						continue
					}

					foreignBase.add(index)

					if (claimedSlotByIndex.get(index)?.path === item.basePath) {
						claimedSlotByIndex.delete(index)
						claimantBySlot.delete(item.basePath)
					}

					if (paths !== undefined && !claimedSlotByIndex.has(index)) {
						claim(index, recordedSlotsOf(paths, item, settings), true)
					}
				}

				if (foreignBase.size > 0) {
					tree = build()
				}
			}
		}

		// An aborted listing stopped some albums early: its absences say nothing about the device.
		if (signal.aborted) {
			degraded = true
		}

		return {
			tree,
			degraded
		}
	}

	private async listRemote({
		remoteDir,
		signal,
		compress,
		convertHeic,
		since
	}: {
		remoteDir: AnyNormalDir
		signal: AbortSignal
		compress: boolean
		convertHeic: boolean
		since: number
	}): Promise<RemoteListing> {
		// Per the SDK contract, entries inside errored subtrees are silently ABSENT from
		// the listing while the call still resolves Ok — the scan errors are collected instead
		// of discarded.
		const {
			listing: { files, dirs = [] },
			scanErrors
		} = await listCameraUploadRemote({
			remoteDir,
			signal,
			since
		})

		// A degraded listing must not be silently authoritative: the diff would see the
		// local counterparts of the missing entries as "missing remotely" and re-upload
		// them. Surface ONE degraded-listing error per pass and PROCEED — a permanent scan
		// error must not stop camera backup forever. The md5 gate shields re-uploads of
		// anything this device already uploaded; the residual risk is version churn on
		// fresh devices, accepted and surfaced here.
		if (scanErrors.length > 0 && !signal.aborted) {
			logger.warn("cameraUpload", "Remote listing degraded by scan errors", {
				errorCount: scanErrors.length,
				firstError: scanErrors[0]
			})

			useCameraUploadStore.getState().addError({
				error: new Error(i18n.t("camera_upload_remote_listing_incomplete"))
			})
		}

		for (const { dir } of dirs) {
			if (dir.tag !== NonRootDir_Tags.Normal) {
				continue
			}

			const resultDir = dir.inner[0]
			const driveItem = unwrappedDirIntoDriveItem(unwrapDirMeta(resultDir))

			// Route through the shared helper so every uuid-keyed cache (including the item
			// map the header title reads) stays coherent.
			if (driveItem.type === "directory") {
				cache.cacheNewNormalDir(resultDir, driveItem)
			}
		}

		const tree: RemoteTree = {}

		// Pre-unwrap metadata and sort by creationTime ascending with filename as tiebreaker,
		// mirroring the listLocal sort order. The server does not guarantee a stable return
		// order, so without sorting, collision resolution would assign different path slots
		// to the same files across runs, causing spurious re-uploads.
		//
		// Timestamps are floored to seconds before comparison to APPROXIMATE the
		// listLocal sort behaviour and absorb sub-second drift / network round-trips.
		// CAVEAT: the upload runs with EXIF-override ON, so for assets with
		// EXIF capture data the remote `meta.created` is NOT effectiveCreationTimestamp
		// (info) — it can differ by the whole timezone offset (an EXIF time without an
		// offset is read in the device's current zone, not the photo's). This sort therefore only roughly mirrors the local one;
		// collision-key symmetry comes from the name-encoded suffix (re-derived from
		// the stored name below), not from this ordering. Null meta falls back to 0,
		// matching the local side's both-null fallback (the upload sends created=0).
		const sortedFiles = files
			.map(file => {
				const unwrapped = unwrapFileMeta(file.file)

				remoteFileMetaCache.set(file.file, unwrapped)

				const meta = unwrapped.meta

				return {
					file,
					meta,
					// Floored-seconds sort key + tiebreak name, precomputed ONCE per
					// file — the comparator otherwise pays Number(bigint) twice per
					// comparison, O(n log n) times.
					sortSec: Math.floor(Number(meta?.created ?? 0) / 1000),
					sortName: meta?.name ?? ""
				}
			})
			.sort((a, b) => {
				const timeDiff = a.sortSec - b.sortSec

				if (timeDiff !== 0) {
					return timeDiff
				}

				return fastLocaleCompare(a.sortName, b.sortName)
			})

		for (const { file, meta, sortSec } of sortedFiles) {
			// `file.path` is the RAW decrypted path — never percent-encoded. It must
			// NOT be percent-decoded (a literal "%20" in a name would corrupt and a
			// literal "%2F" would gain a phantom "/" separator), or the key diverges from
			// the local raw composition and the asset re-uploads forever.
			const fullPath = remoteFilePath(file)
			// Mirror listLocal's key transform exactly (dedupTreeKey):
			// compress ⇒ extension-agnostic stem; convertHeic ⇒ normalize to the post-
			// conversion name. The remote listing already holds the uploaded name (the
			// converted `.jpg`, or the compressed/original ext), so applying the same
			// transform here keeps the remote key symmetric with the local key for one
			// physical asset.
			let path = dedupTreeKey({ path: fullPath, compress, convertHeic })

			if (tree[path]) {
				const slot = resolveCollisionSlot({
					tree,
					path,
					name: meta?.name ?? FileSystem.Paths.basename(fullPath),
					sortSec,
					compress,
					convertHeic
				})

				if (slot === null) {
					continue
				}

				path = slot.path
			}

			tree[path] = file
		}

		return {
			tree,
			// A degraded listing's absences are not evidence of remote deletion —
			// mirror-mode cache drops must only act when this is false.
			degraded: scanErrors.length > 0
		}
	}

	/**
	 * The shield entry for an asset: keyed by the STABLE asset id, with the legacy tree-path key as
	 * fallback until a clean foreground pass re-keys it.
	 *
	 * Background passes hydrate only the abort ledger, not the hash ledger, so they read points from
	 * the kv where foreground reads the loaded index synchronously.
	 */
	private async shieldEntry(
		assetId: string,
		treePath: string,
		background: boolean,
		prefetched: ShieldPrefetch | null
	): Promise<CameraUploadHashEntry | undefined> {
		if (prefetched !== null && background) {
			// Read by id this pass: dropped since (with its legacy path key), or kept. A read asset with
			// no entry by id is always dropped by the wave.
			if (prefetched.dropped.has(assetId)) {
				return undefined
			}

			const entry = prefetched.entries.get(assetId)

			if (entry !== undefined) {
				return entry
			}
		}

		return background
			? ((await cameraUploadState.getHash(assetId)) ?? (await cameraUploadState.getHash(treePath)))
			: (cameraUploadState.getHashSync(assetId) ?? cameraUploadState.getHashSync(treePath))
	}

	private async deltas({
		config,
		convertHeic,
		signal,
		remoteListingSince,
		background
	}: {
		config: Config
		convertHeic: boolean
		signal: AbortSignal
		remoteListingSince: number
		background: boolean
	}): Promise<{
		deltas: LocalFile[]
		localListing: LocalListing
		remoteListing: RemoteListing
	}> {
		if (!config.remoteDir) {
			throw new Error("Remote directory is not set in config")
		}

		const listingStart = performance.now()

		const remote = this.listRemote({
			remoteDir: config.remoteDir,
			signal,
			compress: config.compress,
			convertHeic,
			since: remoteListingSince
		})
		const [localListing, remoteListing] = await Promise.all([
			this.listLocal({
				config,
				convertHeic,
				signal,
				background,
				remote
			}),
			remote
		])

		const listingMs = performance.now() - listingStart

		if (listingMs > SLOW_LISTING_WARN_MS) {
			// The tree sizes are counted only on this branch: Object.keys over a 30k-entry tree
			// allocates a 30k-element array, which is not a price a healthy sync should pay for a log
			// line. On the slow branch it is exactly the number that explains the stall.
			logger.warn("cameraUpload", "Listing was slow", {
				durationMs: listingMs.toFixed(2),
				localFiles: Object.keys(localListing.tree).length,
				remoteFiles: Object.keys(remoteListing.tree).length,
				localDegraded: localListing.degraded,
				remoteDegraded: remoteListing.degraded
			})
		} else {
			logger.debug("cameraUpload", "Listing completed", { durationMs: listingMs.toFixed(2) })
		}

		const localTree = localListing.tree
		const remoteTree = remoteListing.tree
		const deltas: LocalFile[] = []

		// Assets whose remote copy looks older. Whether each is a REAL delta or an already-verified
		// modification time is decided below, once the ledger has been read for all of them at once.
		const mtimeCandidates: { file: LocalFile; path: string; modificationTime: number }[] = []
		// Assets missing at their key while the destination holds a .jpg of their name: backed up converted or
		// compressed before that setting was switched off, perhaps. Their entries tell, in the same read; left
		// to the upload gate each would cost a background pass its own round trips, on every pass.
		const rewrittenCandidates: LocalFile[] = []

		for (const path in localTree) {
			const localFile = localTree[path]

			if (!localFile) {
				continue
			}

			if (localFile.unverified) {
				continue
			}

			const remoteFile = remoteTree[path]

			if (!remoteFile) {
				if (!config.compress && remoteTree[`${stripFilenameExtension(path)}.jpg`]) {
					rewrittenCandidates.push(localFile)
				} else {
					deltas.push(localFile)
				}

				continue
			}

			// Reuses the unwrap listRemote already performed for this exact file object.
			const remoteModified = remoteMeta(remoteFile)?.modified
			const localModified = localFile.info.modificationTime

			if (
				remoteModified != null &&
				localModified != null &&
				normalizeModificationTimestampForComparison(Number(remoteModified)) <
					normalizeModificationTimestampForComparison(localModified)
			) {
				// iOS bumps PHAsset.modificationDate on mere VIEWING, and the new time is never written
				// back to the remote file — so this comparison stays true for the rest of that photo's
				// life and the asset re-enters the delta set on every pass, forever. Once the shield has
				// verified THIS modification time the delta is known to be a no-op, so it is never made.
				//
				// The cost is not just wasted work. A background pass sorts by modificationTime
				// DESCENDING, so freshly-viewed photos sort to the FRONT and consume the run's window
				// before being skipped — browsing the library could starve the real backlog run after run.
				//
				// Deliberately confined to this branch. A delta from the branch above (nothing at that
				// remote path) must still be produced and left to the upload gate, which shields it on
				// purpose: a photo deleted remotely stays deleted unless mirror mode is on.
				//
				// Resolved in one batch after the walk rather than inline: background passes do not page
				// the ledger in, so an inline read is a serial native round trip per candidate and the
				// count grows with how much of the library the user has browsed.
				mtimeCandidates.push({
					file: localFile,
					path,
					modificationTime: localModified
				})
			}
		}

		if (mtimeCandidates.length > 0 || rewrittenCandidates.length > 0) {
			const settings: KeySettings = {
				compress: config.compress,
				convertHeic
			}
			// Both key generations in one read: the stable asset id, and the legacy tree path that a
			// clean foreground pass has not re-keyed yet.
			const entries = await cameraUploadState.getHashMany([
				...mtimeCandidates.map(candidate => candidate.file.info.id),
				...mtimeCandidates.map(candidate => candidate.path),
				...rewrittenCandidates.map(file => file.info.id)
			])

			for (const file of rewrittenCandidates) {
				const entry = entries.get(file.info.id)
				const home = recordedOwnSlot(entry, file, localTree, settings)

				// The upload gate's decision, and only where the file it stands on is still there.
				if (
					home === null ||
					!home.remoteKeys.some(key => remoteTree[key] !== undefined) ||
					!shieldCoversModification(entry, file.info.modificationTime, home.recordedPath)
				) {
					deltas.push(file)
				}
			}

			for (const candidate of mtimeCandidates) {
				const entry = entries.get(candidate.file.info.id) ?? entries.get(candidate.path)
				// Same coverage as the upload gate: judged at a slot of its own the entry records, unless
				// another listed asset holds it.
				const coveredPath = recordedOwnSlot(entry, candidate.file, localTree, settings)?.recordedPath ?? candidate.path

				if (shieldCoversModification(entry, candidate.modificationTime, coveredPath)) {
					continue
				}

				deltas.push(candidate.file)
			}
		}

		return {
			deltas,
			localListing,
			remoteListing
		}
	}

	public async getConfig(): Promise<Config> {
		return withConfigDefaults(await secureStore.get<Config>(this.secureStoreKey))
	}

	private async ensureParentDirectoryExists({
		config,
		signal,
		originalPath
	}: {
		config: Config
		signal: AbortSignal
		originalPath: string
	}): Promise<AnyNormalDir> {
		if (!config.remoteDir) {
			throw new Error("Remote directory is not set in config")
		}

		// Count separators without split()'s per-call array allocation — this runs
		// once per uploading delta.
		let slashCount = 0

		for (let charIndex = 0; charIndex < originalPath.length; charIndex++) {
			if (originalPath.charCodeAt(charIndex) === 47) {
				slashCount++
			}
		}

		if (slashCount <= 1) {
			return config.remoteDir
		}

		if (slashCount !== 2) {
			throw new Error(i18n.t("error_generic"))
		}

		const parentDirName = FileSystem.Paths.dirname(originalPath).replace(/\//g, "")
		const cacheKey = `${config.remoteDir.inner[0].uuid}:${parentDirName.toLowerCase().trim()}`
		const entry = this.ensureParentDirectoryExistsCache.get(cacheKey)

		if (entry && entry.expires > Date.now()) {
			return entry.value
		}

		this.ensureParentDirectoryExistsCache.delete(cacheKey)

		if (parentDirName.length === 0 || parentDirName === ".") {
			throw new Error(i18n.t("error_generic"))
		}

		// Dedupe concurrent createDir calls for the same parent: before the TTL cache
		// populates, every concurrent delta for one album fired its own createDir round
		// trip (server-side get-or-create under a global drive lock — correct, but N
		// serialized round trips). The first caller creates the in-flight promise, the
		// rest await it; entries remove themselves once settled, so a failed createDir
		// can be retried.
		const remoteDir = config.remoteDir

		return await this.ensureParentDirectoryExistsInFlight.coalesce(cacheKey, async () => {
			const { authedSdkClient } = await auth.getSdkClients()
			const dir = new AnyNormalDir.Dir(
				await authedSdkClient.createDir(remoteDir, parentDirName, {
					signal
				})
			)

			this.ensureParentDirectoryExistsCache.set(cacheKey, { value: dir, expires: Date.now() + 15000 })

			return dir
		})
	}

	public async sync(params?: {
		maxUploads?: number
		background?: boolean
		manual?: boolean
		/**
		 * remoteListingPosition() after which a remote walk may be taken over instead of walking
		 * again. Defaults to the pass's own start; pull-to-refresh passes the gesture's, so the
		 * grid refetch it just awaited is reused.
		 */
		remoteListingSince?: number
		/**
		 * Wall-clock instant (Date.now()) after which the pass must stop picking up NEW work.
		 *
		 * A budgeted background run previously relied solely on the abort that fires at the run
		 * deadline. Aborting mid-transfer is expensive: every asset in flight gets a persisted
		 * background-abort recorded, and MAX_BACKGROUND_UPLOAD_ABORTS of those exile it from
		 * background runs entirely. With the per-run file cap gone a pass works through the whole
		 * delta set instead of three files, so a hard abort no longer costs at most three assets — it
		 * costs everything the pass had open (BACKGROUND_UPLOAD_PIPELINE_CONCURRENCY workers, sized to
		 * stagingMutex so none of them parks on it). The soft stop is therefore checked at three
		 * points, each guarding a different way a worker can find itself still running after the
		 * window shut: at the loop top, which stops new pickups; before the expensive block, since
		 * every worker already past the loop top would otherwise hash, stage, transform and upload a
		 * whole delta regardless; and once the staging permit is in hand, which is the moment the work
		 * would really start. A transform that had to wait for its turn to decode asks once more. That
		 * leaves the hard abort as the backstop it was meant to be.
		 */
		deadlineAt?: number
	}): Promise<{
		success: boolean
		error?: unknown
		skipped?: CameraUploadSkipReason
		uploaded?: number
		/**
		 * The pass stopped before finishing its delta set (its deadlineAt window ran out, or it was
		 * aborted) AFTER settling at least one delta. Tells the background task that work remains and that
		 * another run gets through it, so it can ask for a follow-up run instead of leaving the rest to the
		 * next photo or the next scheduled run. A pass that settled nothing (the window spent on the
		 * listing, an asset aborted mid-transfer every time) is not incomplete: an immediate follow-up
		 * would only repeat it, so the rest waits for the next photo or the next scheduled run.
		 */
		incomplete?: boolean
		/** An "only while charging" pass stopped because the device left power: says nothing about progress. */
		stoppedOffPower?: boolean
	}> {
		const remoteListingSince = params?.remoteListingSince ?? remoteListingPosition()
		// Capture the controller once so that cancel() — which aborts it and creates a
		// fresh one for future syncs — reliably stops every operation in this sync via
		// the captured reference, regardless of when during execution cancel() fires.
		const abortController = this.globalAbortController
		const pass = {}
		// The transfer scope this pass's uploads run under. When it is cancelled the pass stops picking up
		// work, or the next photos would start in place of the cancelled ones. The background scope is only
		// ever cancelled by an explicit "cancel all", which is what tells the user's cancel from the one the
		// app makes on leaving the foreground.
		let scopeSignal = transfers.scopeSignal(params?.background === true)
		const cancelAllSignal = transfers.scopeSignal(true)
		let skipped: CameraUploadSkipReason | undefined = undefined
		let uploaded = 0
		// Set when a soft-stop checkpoint ends the pass (see windowSpent below). Every checkpoint sits where a
		// delta is about to be worked on, so a stop there always leaves that delta (and any after it) undone.
		let stoppedAtDeadline = false
		// "Only while charging" pass state. `onPowerNow` is the latest known power state (null: not yet
		// known); a checkpoint that finds it false stops the pass like a spent window and records
		// `stoppedUnplugged`, so a brief unplug between checkpoints stops nothing. `replugged`: power came
		// back after that stop. Fed by the battery listener and, since expo-battery's Android listener goes
		// quiet once the app is backgrounded, by a throttled poll from the checkpoints (pollPower).
		let onPowerNow: boolean | null = null
		// What this pass says for the Photos "waiting for power" line: null when the setting is off or the
		// pass ended before the charging gate, so such passes never write to the store.
		let waitingForPower: boolean | null = null
		let stoppedUnplugged = false
		let replugged = false
		// The connection became cellular while the setting forbids uploading over it.
		let stoppedOnCellular = false
		let watchingPower = false
		let lastPowerPollAt = Date.now()
		const observePower = (state: Battery.BatteryState): void => {
			onPowerNow = isOnPower(state)

			if (onPowerNow && stoppedUnplugged) {
				replugged = true
			}
		}
		const pollPower = (): void => {
			if (!watchingPower || Date.now() - lastPowerPollAt < POWER_POLL_INTERVAL_MS) {
				return
			}

			lastPowerPollAt = Date.now()

			readBatteryState()
				.then(observePower)
				.catch(() => {})
		}
		// Deltas this pass neither uploaded nor gave up on: a failed or aborted upload. Holds back the
		// media-trigger watermark, so the trigger keeps waking for them. Assets given up on (past
		// MAX_UPLOAD_FAILURES, surfaced for a manual retry) or exiled from background runs (past
		// MAX_BACKGROUND_UPLOAD_ABORTS) are not counted: the foreground pass is what retries those.
		let unresolved = 0
		// Whether an abort left deltas the upload pipeline never picked up.
		let deltasLeft = false
		// Deltas this pass settled: uploaded, found already in the destination, or re-verified unchanged. Each
		// one is work the next pass no longer does, which is what makes a follow-up run worth asking for.
		let settled = 0

		const result = await run(async defer => {
			if (this.syncing) {
				// A foreground sync arriving while a budgeted BACKGROUND pass is in flight would be
				// silently dropped here — but the background pass still has a bounded window, so the
				// user's foreground request may still have work to do. Remember to re-fire it on completion.
				if (this.syncingBackground && !params?.background) {
					this.foregroundRerunRequested = true
				}

				skipped = "alreadySyncing"

				return
			}

			this.syncing = true
			this.syncingBackground = params?.background === true
			this.slotOwner = pass

			defer(() => {
				if (this.slotOwner === pass) {
					this.syncing = false
					this.syncingBackground = false
				}
			})

			// Coalesce non-manual triggers (reconnect/foreground/background fan-out) that arrive
			// within AUTO_SYNC_MIN_INTERVAL_MS of a completed foreground pass. lastCompletedAt is only
			// stamped after a real pass (below), so this never suppresses a retry after an early skip,
			// and manual syncs always bypass.
			if (!params?.manual && Date.now() - this.lastCompletedAt < AUTO_SYNC_MIN_INTERVAL_MS) {
				skipped = "coalesced"

				return
			}

			const config = await this.getConfig()

			if (!config.enabled || config.albumIds.length === 0 || !config.remoteDir) {
				skipped = "notConfigured"

				return
			}

			if (params?.background && !config.background) {
				skipped = "backgroundDisabled"

				return
			}

			const [netState, permissions] = await Promise.all([
				NetInfo.fetch(),
				hasAllNeededMediaPermissions({ library: "all", needCamera: false })
			])

			if (!permissions) {
				skipped = "noPermissions"

				return
			}

			// Listing and uploading need the server, or every call fails into the error store. The interface
			// comes from the awaited fetch(); reachability is the SDK probe's last answer, null on a cold
			// headless run whose probe has not settled. Counting null as offline forfeited the whole OS
			// window, so the accepted trade: a connected-but-unreachable device (captive portal) whose probe
			// has not settled proceeds and fails into the error store, bounded by the run budget.
			if (!computeOnline(netState.isConnected, reachability.getReachable())) {
				skipped = "offline"

				return
			}

			if (!config.cellular && netState.type === "cellular") {
				skipped = "cellularBlocked"

				return
			}

			// The toggle reads "Pause syncing when the battery is low", so ON must PAUSE. It used to be
			// enforced inverted — `!config.lowBattery` ran the check — which meant the default (false)
			// silently no-oped every sync, foreground and manual included, whenever Battery Saver / Low
			// Power Mode was on, while switching it on made pausing impossible. Note this is a MODE
			// check, not a battery level one: both platforms can report it at any charge level.
			if (config.lowBattery) {
				const lowPowerMode = await Battery.isLowPowerModeEnabledAsync()

				if (lowPowerMode) {
					skipped = "lowPower"

					return
				}
			}

			// "Only while charging", for every pass including manual ones, like the gates above. Reads,
			// listener and poll exist only while the setting is on.
			if (config.onlyWhileCharging) {
				// Subscribed before the first read, so a change while it is in flight is not missed.
				// Unplugged mid-pass: stop picking up new work at the next checkpoint (windowSpent); what is
				// in flight finishes, and the pass reports itself incomplete.
				const subscription = Battery.addBatteryStateListener(({ batteryState }) => {
					observePower(batteryState)
				})

				defer(() => {
					subscription.remove()
				})

				const initialState = await readBatteryState()

				// The listener may already have reported something newer.
				onPowerNow ??= isOnPower(initialState)

				if (!isOnPower(initialState)) {
					skipped = "notCharging"
					waitingForPower = true

					return
				}

				watchingPower = true
				waitingForPower = false
			}

			// Destination-existence gate: if the configured remote directory was deleted or moved
			// to the trash on the server, every listRemote / createDir / upload below would fail
			// into the error store and surface banners forever. Exit early and silently — same shape as
			// the `!config.remoteDir` bail above: every gate here returns before setSyncing(true) is ever
			// published, so nothing flickers in the UI. (The skip REASON is surfaced through sync()'s
			// result instead, which is what the background run log records.) Only a DEFINITIVE verdict
			// bails: undefined (deleted) or a Trash-parented Dir.
			// The account root can never be deleted/trashed, so it needs no request. A TRANSIENT
			// getDirOptional failure (network) must NOT bail — fall through to the normal pipeline,
			// which already tolerates a degraded remote listing; the md5 cache shields re-uploads.
			const remoteDir = config.remoteDir

			if (remoteDir.tag !== AnyNormalDir_Tags.Root) {
				const destinationCheck = await run(async () => {
					const { authedSdkClient } = await auth.getSdkClients()

					return isDirUsable(
						await authedSdkClient.getDirOptional(remoteDir.inner[0].uuid, {
							signal: abortController.signal
						})
					)
				})

				if (destinationCheck.success && !destinationCheck.data) {
					logger.warn("cameraUpload", "Remote destination is unusable (deleted or trashed), skipping sync", {
						remoteDirUuid: remoteDir.inner[0].uuid
					})

					skipped = "destinationMissing"

					return
				}
			}

			// The shield is scoped to ONE destination. Its entries mean "this content is already at its
			// destination", but the tree paths they carry are relative to the camera-upload root, so
			// they keep matching after the user repoints camera upload — and a brand new empty folder
			// then reads as "everything was deleted remotely", which is deliberately not re-uploaded.
			// The library would look backed up while the new folder stayed empty.
			//
			// Runs after the destination-existence gate so a deleted/trashed directory can never wipe
			// the shield, and in background too — the first background fire after a change must not
			// upload against a shield built for somewhere else.
			const destinationUuid = remoteDir.inner[0].uuid

			const destinationResult = await run(async () => {
				const syncedDestination = await cameraUploadState.getSyncedDestination()

				if (syncedDestination === null) {
					// Never recorded: an install that predates this tracking. Adopt the current destination
					// WITHOUT clearing — treating unknown as "changed" would re-upload every existing
					// user's whole library on upgrade.
					await cameraUploadState.setSyncedDestination(destinationUuid)

					return
				}

				if (syncedDestination !== destinationUuid) {
					logger.warn("cameraUpload", "Remote destination changed, dropping the hash shield so the library re-uploads", {
						from: syncedDestination,
						to: destinationUuid
					})

					// Recorded only once the wipe succeeded: remembering a clear that did not happen would
					// leave a shield built for the old destination in place forever.
					await cameraUploadState.clearHashes()
					await cameraUploadState.setSyncedDestination(destinationUuid)
				}
			})

			if (!destinationResult.success) {
				// Neither adopt nor clear. Adopting on a failed READ is the trap: it records the current
				// destination against a shield built for the previous one, and the mismatch is then never
				// seen again. Leaving the record untouched costs this pass and self-heals on the next.
				logger.warn("cameraUpload", "Destination check failed, leaving the hash shield untouched", {
					error: destinationResult.error
				})
			}

			// Cancelled at the gates: a successor may be publishing its own state already.
			if (abortController.signal.aborted) {
				return
			}

			// Update UI state
			this.indicatorOwner = pass

			useCameraUploadStore.getState().setSyncing(true)

			defer(() => {
				if (this.indicatorOwner === pass) {
					useCameraUploadStore.getState().setSyncing(false)
				}
			})

			// Read the global HEIC→JPG toggle ONCE per sync so listLocal, listRemote and
			// the upload pipeline all use the SAME value. A mid-sync flip can't then make
			// the local (.heic) and remote (.jpg) dedup keys diverge and re-upload forever.
			const convertHeic = await isConvertHeicToJpgEnabled()

			// Hydrate the durable ledger before any shield read. Foreground pages the whole hash index
			// into memory (getHashSync); background loads only the small abort ledger and reads hashes
			// point-wise from kv (getHash) to avoid paging a 50k index per headless fire.
			const ledgerStart = performance.now()

			if (params?.background) {
				await cameraUploadState.loadAborts()
			} else {
				await cameraUploadState.loadHashes()
				await cameraUploadState.loadAborts()
			}

			const ledgerMs = performance.now() - ledgerStart

			if (ledgerMs > SLOW_LEDGER_WARN_MS) {
				logger.warn("cameraUpload", "Ledger hydration was slow", {
					durationMs: ledgerMs.toFixed(2),
					background: params?.background === true
				})
			} else {
				logger.debug("cameraUpload", "Ledger hydrated", {
					durationMs: ledgerMs.toFixed(2),
					background: params?.background === true
				})
			}

			// Android media trigger (modules/filen-media-trigger): where MediaStore stood before this pass
			// listed it. Read BEFORE listing, so a photo saved while the listing runs is never counted as
			// covered by this pass. Committed at the end only if the pass finished everything it found.
			const generationAtListing = currentMediaGeneration()

			const {
				deltas: allDeltas,
				localListing,
				remoteListing
			} = await this.deltas({
				config: params?.background
					? {
							...config,
							includeVideos: false
						}
					: config,
				convertHeic,
				signal: abortController.signal,
				remoteListingSince,
				background: params?.background === true
			})

			// Hygiene: drop md5-cache entries whose local asset is gone from the
			// device (cheap set difference against the local tree). Gated on a
			// foreground pass (background forces includeVideos=false, so every video
			// would falsely look "gone") and a CLEAN local listing (a degraded
			// listing's absences are not evidence the asset left the device). A pass
			// cancelled meanwhile writes nothing.
			if (!params?.background && !localListing.degraded && !abortController.signal.aborted) {
				const localAssetIds = new Set<string>()

				for (const path in localListing.tree) {
					const file = localListing.tree[path]

					if (file) {
						localAssetIds.add(file.info.id)
					}
				}

				// One batch per wave: a 50k-library re-key must not become O(n) serialized kv writes.
				const upserts: [string, CameraUploadHashEntry][] = []
				const deletes: string[] = []
				const rekeyed = new Set<string>()

				for (const key of cameraUploadState.hashKeys()) {
					// Legacy path-keyed entry (tree paths always start with "/", asset ids never
					// do): re-key it under the stable asset id while the path→asset mapping is
					// still known, then drop the path key. A path entry whose file is absent from
					// the tree is unmappable and deleted — the fate the old prune gave it anyway.
					if (key.startsWith("/")) {
						const file = localListing.tree[key]

						if (file && cameraUploadState.getHashSync(file.info.id) === undefined && !rekeyed.has(file.info.id)) {
							const entry = cameraUploadState.getHashSync(key)

							if (entry !== undefined) {
								upserts.push([file.info.id, entry])
								rekeyed.add(file.info.id)
							}
						}

						deletes.push(key)

						continue
					}

					if (!localAssetIds.has(key)) {
						deletes.push(key)
					}
				}

				if ((upserts.length > 0 || deletes.length > 0) && !abortController.signal.aborted) {
					await cameraUploadState.applyHashBatch({ upserts, deletes })
				}
			}

			// Mirror mode ("Re-upload deleted photos", default OFF): when enabled,
			// an entry whose key is present locally but ABSENT from a CLEAN remote
			// listing loses its md5-cache shield, so the already-fired delta below
			// re-uploads it naturally. A degraded listing's absences are not evidence
			// of deletion and never drop anything. When OFF (default), the shield is
			// deliberate: photos deleted remotely stay deleted.
			const reuploadDeleted = (await secureStore.get<boolean>(CAMERA_UPLOAD_REUPLOAD_DELETED_SECURE_STORE_KEY)) === true

			// FOREGROUND mirror mode drops the shield tree-wide (one batch). The BACKGROUND variant is
			// scope-narrowed below: a budgeted background pass can only upload the picked deltas, so its
			// tree-wide wave (O(local-tree) point deletes per fire) is replaced by dropping the shield
			// ONLY for the picked deltas — unpicked remote-absent keys wait for the next foreground pass.
			// An asset keyed this pass away from the slot its entry records for it (its collision group
			// shrank) is not missing from the destination while that slot is still there: dropping its
			// entry would re-upload it under its current key, over whatever sits there.
			const keySettings: KeySettings = {
				compress: config.compress,
				convertHeic
			}
			const ownSlotInDestination = (entry: CameraUploadHashEntry | undefined, file: LocalFile): boolean => {
				for (const slot of ownSlotsOffKey(entry, file, keySettings)) {
					if (slot.remoteKeys.some(key => remoteListing.tree[key] !== undefined && isFreeFor(localListing.tree, key, file))) {
						return true
					}

					// The current key as other settings recorded it: about the current key too, and gone.
					if (slot.path === file.path) {
						return false
					}
				}

				return false
			}

			if (reuploadDeleted && !remoteListing.degraded && !params?.background) {
				const deletes: string[] = []

				for (const key in localListing.tree) {
					if (!remoteListing.tree[key]) {
						const file = localListing.tree[key]

						if (file && ownSlotInDestination(cameraUploadState.getHashSync(file.info.id), file)) {
							continue
						}

						if (file) {
							deletes.push(file.info.id)
						}

						// Legacy path-keyed entry from before the asset-id migration.
						deletes.push(key)
					}
				}

				if (deletes.length > 0 && !abortController.signal.aborted) {
					await cameraUploadState.applyHashBatch({ deletes })
				}
			}

			// A background pass sorts newest-modified first so the most recently captured media is
			// prioritised within the limited OS execution window. It no longer takes a small fixed slice:
			// the window itself is the budget. A fixed cap of 3 meant a fire finished its three parallel
			// uploads in seconds and then exited, leaving most of a granted window unused, while the
			// foreground pass (uncapped) did all the real work — which is why background backup only ever
			// moved a handful of photos a day. `deadlineAt` now bounds the pass instead (see the worker
			// loop), so it drains for as long as the OS actually granted. maxUploads stays supported as an
			// explicit ceiling for any caller that wants one — passing it opts into the same sort-then-cap
			// treatment, on a foreground pass too. Only a foreground pass with NO ceiling takes the set
			// as-is (no caller does today).
			//
			// Background picks also skip assets whose uploads already burned >= MAX_BACKGROUND_UPLOAD_ABORTS
			// run budgets: without the persisted skip, an asset too large for the OS window is
			// re-picked every run forever — partial-upload data + battery with zero forward progress. The
			// skip is silent and background-only; the asset uploads on the next unbudgeted foreground sync.
			// Explicit rather than truthiness: `maxUploads: 0` is a real (if unused) ceiling meaning
			// "upload nothing", and a truthy test would silently widen it to the whole set.
			const prioritised = params?.background === true || params?.maxUploads !== undefined
			const eligibleDeltas = prioritised
				? allDeltas
						.filter(
							localFile =>
								!params?.background || (cameraUploadState.getAbort(localFile.info.id) ?? 0) < MAX_BACKGROUND_UPLOAD_ABORTS
						)
						.sort(
							(a, b) =>
								(b.info.modificationTime ?? b.info.creationTime ?? 0) -
								(a.info.modificationTime ?? a.info.creationTime ?? 0)
						)
				: allDeltas
			const deltas = prioritised ? eligibleDeltas.slice(0, params?.maxUploads ?? eligibleDeltas.length) : eligibleDeltas

			// Background mirror wave reads, reused by the upload gate (see shieldEntry).
			let prefetched: ShieldPrefetch | null = null

			// BACKGROUND mirror mode: drop the shield ONLY for the picked deltas whose tree key is
			// absent from the clean remote listing, right before the worker runs (scope-narrowing
			// constraint — a background pass can only upload the picks; unpicked remote-absent keys
			// are handled by the next foreground pass's tree-wide wave).
			if (reuploadDeleted && !remoteListing.degraded && params?.background) {
				const mirrorDeletes: string[] = []
				const missing = deltas.filter(localFile => !remoteListing.tree[localFile.path])

				if (missing.length > 0) {
					const { entries, failed } = await cameraUploadState.getHashManyChecked(missing.map(localFile => localFile.info.id))

					// Handed to the upload gate so it does not read these entries from kv again. Not on a
					// failed read: the gate then reads for itself, as before.
					if (!failed) {
						prefetched = {
							entries,
							dropped: new Set()
						}
					}

					for (const localFile of missing) {
						if (ownSlotInDestination(entries.get(localFile.info.id), localFile)) {
							continue
						}

						mirrorDeletes.push(localFile.info.id)
						mirrorDeletes.push(localFile.path)
						prefetched?.dropped.add(localFile.info.id)
					}
				}

				if (mirrorDeletes.length > 0 && !abortController.signal.aborted) {
					await cameraUploadState.applyHashBatch({ deletes: mirrorDeletes })
				}
			}

			// Per-delta pipelines run through an index-cursor worker pool instead of one
			// async closure per delta inside Promise.allSettled: beyond the pool width,
			// the old shape queued every remaining delta on the staging Semaphore, whose
			// FIFO waiter array shift()s per release — O(n²) churn at camera-roll scale.
			let nextDeltaIndex = 0

			// Field instrumentation for the pipeline's own cost, summarized once per pass below.
			// `hashed` is the one that matters: every increment is a full-file md5 read on the JS
			// thread, so a pass that hashes thousands is the freeze, not a symptom of it. The mtime
			// shield is supposed to keep this near zero in the steady state.
			let shieldSkips = 0
			let hashed = 0
			let remoteSkips = 0

			// Built on FIRST USE, not up front: a steady-state pass answers every delta from the mtime
			// shield and never reaches the content check, so it must not pay to walk the remote tree.
			let remoteContentHashes: RemoteContentHashIndex | null = null

			// Candidates are narrowed by SIZE before anything is read: only content of the same length
			// can share a hash, so an empty result means the check provably cannot hit and the caller
			// skips the file read entirely. On a first sync — no hash-bearing files in the destination
			// at all — that removes every BLAKE3 read in the pass.
			const remoteContentHashesIn = (treePath: string, size: number | null): ReadonlySet<string> => {
				if (size === null) {
					return NO_REMOTE_CONTENT_HASHES
				}

				remoteContentHashes ??= buildRemoteContentHashIndex(remoteListing.tree)

				return remoteContentHashBucket(remoteContentHashes, parentTreePath(treePath), size)
			}

			// Destination files by their full name, and the full names of the listed assets. Built on first need:
			// only an upload to a key whose remote file has another name, or an unrecorded one, asks.
			let remoteFilesByPath: Map<string, RemoteFile> | null = null
			let listedPaths: Set<string> | null = null

			const remoteFileAt = (path: string): RemoteFile | undefined => {
				const atKey = remoteListing.tree[dedupTreeKey({ path, ...keySettings })]

				// A file is never keyed elsewhere while its own key is free.
				if (atKey === undefined || remoteFilePath(atKey) === path) {
					return atKey
				}

				if (remoteFilesByPath === null) {
					remoteFilesByPath = new Map()

					for (const key in remoteListing.tree) {
						const file = remoteListing.tree[key] as RemoteFile

						remoteFilesByPath.set(remoteFilePath(file), file)
					}
				}

				return remoteFilesByPath.get(path)
			}

			const isListedPath = (path: string): boolean => {
				if (listedPaths === null) {
					listedPaths = new Set()

					for (const key in localListing.tree) {
						listedPaths.add((localListing.tree[key] as LocalFile).originalPath.toLowerCase())
					}
				}

				return listedPaths.has(path)
			}

			// Whether uploading an asset as `path` would replace a remote file that is not its own. Conversion and
			// Compress rename the upload, so the file its entry records under other settings need not be the one
			// of that name. An entry without paths covers every one.
			const replacesOtherFile = (
				path: string,
				file: LocalFile,
				entry: CameraUploadHashEntry | undefined,
				recordedElsewhere: boolean
			): boolean => {
				const remoteFile = remoteFileAt(path)
				const paths = recordedHashEntryPaths(entry)

				if (remoteFile === undefined || (entry !== undefined && (paths === undefined || recordsRemoteFile(paths, path)))) {
					return false
				}

				return (
					recordedElsewhere ||
					looksLikeDifferentPhoto(file.info, remoteMeta(remoteFile)) ||
					(path !== file.originalPath.toLowerCase() && isListedPath(path))
				)
			}

			// One definition for all three soft-stop checkpoints below (see deadlineAt on sync()). A cancelled
			// transfer scope, a connection that became cellular while that is not allowed (null, no interface
			// reported yet, is not cellular) and lost power stop any pass; the clock stops only one given a
			// deadline, so never a foreground pass. A true answer also records stoppedAtDeadline: the
			// checkpoint is about to give up.
			const windowSpent = (): boolean => {
				if (scopeSignal.aborted) {
					stoppedAtDeadline = true

					return true
				}

				if (stoppedOnCellular || (!config.cellular && reachability.getInterfaceType() === "cellular")) {
					stoppedAtDeadline = true
					stoppedOnCellular = true

					return true
				}

				pollPower()

				if (stoppedUnplugged || onPowerNow === false) {
					stoppedAtDeadline = true
					stoppedUnplugged = true

					return true
				}

				if (params?.deadlineAt === undefined || Date.now() < params.deadlineAt) {
					return false
				}

				stoppedAtDeadline = true

				return true
			}

			const uploadWorker = async (): Promise<void> => {
				while (true) {
					const index = nextDeltaIndex++

					if (index >= deltas.length) {
						return
					}

					if (abortController.signal.aborted) {
						deltasLeft = true

						return
					}

					// Soft stop, checkpoint 1 of 3 (see deadlineAt on sync()): stop picking up NEW work once
					// the run's window is spent, so what is already in flight can finish rather than being
					// killed by the hard abort. That abort records a persisted background-abort per
					// in-flight asset, and MAX_BACKGROUND_UPLOAD_ABORTS of them exile an asset from
					// background runs entirely — with the pipeline draining a whole window rather than
					// three files, a deadline landing mid-batch would exile a batch at a time. Cheapest of
					// the three checks and the only one that also avoids the per-delta shield read below.
					if (windowSpent()) {
						return
					}

					const localFile = deltas[index] as LocalFile
					const assetId = localFile.info.id

					if ((this.uploadFailures.get(assetId) ?? 0) >= MAX_UPLOAD_FAILURES) {
						logger.warn("cameraUpload", "Asset skipped after max upload failures", {
							assetId,
							maxFailures: MAX_UPLOAD_FAILURES
						})

						// Surface the skipped asset (id + filename) so the user can retry it from
						// the issues modal. The skip DECISION still keys on uploadFailures above — this is
						// a UI-surfacing list only.
						useCameraUploadStore.getState().addSkippedAsset({
							id: assetId,
							name: localFile.info.filename
						})

						continue
					}

					// Fast path: iOS bumps asset modificationTime on mere VIEWING,
					// so this delta fires every sync for view-touched photos. When the
					// mtime equals the one we last verified the md5 against, skip
					// immediately — no getUri() (which re-downloads iCloud-offloaded
					// originals) and no md5 hash. -1 is the "never verified" sentinel
					// (legacy string entries migrate through it) and never matches.
					// Read before the run() wrapper: never-throwing shield reads, so the steady-state
					// skip pays no run/defer machinery. Foreground reads the loaded index synchronously;
					// background awaits a point kv read (still never-throwing) before entering run().
					// Shield entries are keyed by the STABLE asset id: tree paths are rewritten by the
					// compress/convertHeic toggles (dedupTreeKey), so path-keyed entries were orphaned
					// (and then pruned) on every toggle — re-uploading already-backed-up content in both
					// toggle directions. The path lookup is the LEGACY fallback until a clean foreground
					// pass migrates old entries to id keys (see the hygiene prune in sync()).
					const cachedEntry = await this.shieldEntry(localFile.info.id, localFile.path, params?.background === true, prefetched)
					const modificationTime = localFile.info.modificationTime
					// Where this asset actually lives: the slot its entry records for it when that differs
					// from its key this pass (its collision group shrank, or a background pass made no
					// claim), unless another listed asset holds that slot. Uploading under the key instead
					// would write a new version over whatever sits there.
					const home = recordedOwnSlot(cachedEntry, localFile, localListing.tree, keySettings)
					let target: { path: string; suffix: string } = home ?? {
						path: localFile.path,
						suffix: localFile.collisionSuffix
					}
					// The entry is judged at the target (as recorded, which toggled settings may have keyed
					// differently), exactly as for any asset at its own key: a target deleted from the
					// destination stays deleted unless mirror mode drops the entry.
					const coveredPath = home?.recordedPath ?? target.path

					if (shieldCoversModification(cachedEntry, modificationTime, coveredPath)) {
						shieldSkips++

						continue
					}

					// Primary soft stop. Placed HERE, past the mtime-shield fast path but before anything
					// expensive, because everything below is expensive: getUri, a full-file MD5, often a
					// second full-file BLAKE3 for the destination check, staging, transform, upload. The
					// loop-top check alone was not enough — every worker already past it would still run
					// this entire block after the window closed. The shield skip above stays outside the
					// gate deliberately: it is a cheap decision on an entry already fetched (see the fast path above — the
					// fetch is an in-memory index read on foreground, one kv point get on background), and
					// gating it would make the run re-consider those assets next time for nothing.
					if (windowSpent()) {
						return
					}

					const result = await run(async defer => {
						// Reconstruct the Asset on demand (synchronous constructor — race-free)
						// instead of holding a shared object per pending delta across the whole
						// sync; the retry shields the one remaining async shared-object call (#40).
						const assetUri = await withReleasedSharedObjectRetry(() =>
							new MediaLibrary.Asset(localFile.info.id).getUri(assetUriOptionsFor(localFile.info.mediaType))
						)

						if (!assetUri) {
							throw new Error(i18n.t("camera_upload_file_missing"))
						}

						// getUri() hands back a URL, not a path. Reduce it to one here, at the single
						// point where a platform URI enters the pipeline, so everything downstream deals
						// only in paths — see stripUriFragmentAndQuery for why the two cannot be treated
						// alike, and why this belongs here rather than in the normalize helpers.
						const uri = stripUriFragmentAndQuery(assetUri)

						const assetFile = new FileSystem.File(uri)

						if (!assetFile.exists) {
							throw new Error(i18n.t("camera_upload_file_missing"))
						}

						// Counted so a pass whose cost is dominated by hashing is visible in the
						// field log (see SLOW_PIPELINE_WARN_HASHES).
						hashed++

						const md5 = await hashAsset(uri, "MD5", abortController.signal)

						// The live entry is read and replaced with no await in between, so workers uploading one
						// asset to several albums at once keep each other's paths (setHash updates memory before
						// it first awaits, in background passes too). Not shieldEntry: in a background pass that
						// awaits the kv, and could bring back an entry the mirror wave dropped.
						const recordHash = async (path: string, coversAll: boolean): Promise<void> => {
							const verifiedModificationTime = modificationTime ?? -1

							await cameraUploadState.setHash(
								assetId,
								coversAll
									? {
											md5,
											verifiedModificationTime
										}
									: recordedHashEntry({
											previous: cachedEntry,
											live: cameraUploadState.getHashSync(assetId),
											md5,
											verifiedModificationTime,
											path
										})
							)
						}

						if (cachedEntry && md5 === cachedEntry.md5 && hashEntryCoversPath(cachedEntry, coveredPath)) {
							// Content unchanged (view-touched mtime bump or a remotely-
							// deleted photo with mirror mode off). Record the mtime this
							// md5 was just verified against so the next pass takes the
							// fast path above — this also upgrades legacy string entries
							// to the object shape (and re-keys legacy path entries by id).
							// Path coverage is part of the guard: unchanged content still
							// uploads to an album folder the entry doesn't cover yet.
							await recordHash(coveredPath, cachedEntry.paths === undefined)

							settled++

							return
						}

						// Past here an upload is certain, which is what makes one more hash worth
						// paying for: if this exact content already sits in the destination folder
						// under another name, it cancels a whole file transfer. Recording the shield
						// entry is what an upload would have done, so the next pass takes the mtime
						// fast path instead of hashing again. Resolves the path to record, null when not there.
						const pathInDestination = async (file: FileSystem.File): Promise<string | null> => {
							// The file at the base key this asset was moved off (see foreignBasePath): with equal
							// content it is this photo after all, whatever its times say.
							const foreignBasePath = localFile.foreignBasePath
							const foreignBase = foreignBasePath === undefined ? undefined : remoteListing.tree[foreignBasePath]
							const foreignMeta = foreignBase === undefined ? undefined : remoteMeta(foreignBase)
							const foreignHash = foreignMeta && Number(foreignMeta.size) === file.size ? foreignMeta.hash : undefined
							// Mirror mode ("Re-upload deleted photos") asks for anything missing from its
							// remote path to be put back. Cancelling that because the same bytes sit in the
							// folder under another name both overrides the setting and never converges: the
							// mirror wave drops the shield entry every pass, this re-creates it, and the
							// asset pays a full MD5 + BLAKE3 read forever. Only this branch is affected —
							// with mirror off, skipping a duplicate is exactly what should happen.
							const candidates =
								reuploadDeleted && !remoteListing.tree[target.path]
									? NO_REMOTE_CONTENT_HASHES
									: remoteContentHashesIn(target.path, file.size)

							// Nothing of this length is up there, so nothing of this content is either.
							if (candidates.size === 0 && foreignHash === undefined) {
								return null
							}

							// The check is an OPTIMISATION, so a hash failure falls through to the upload
							// rather than failing the asset. BLAKE3 runs through a different native path than
							// MD5, so an engine-specific read failure would otherwise error this asset on
							// every pass instead of merely skipping a shortcut.
							const digest = await run(async () => await hashAsset(file.uri, "BLAKE3", abortController.signal))

							if (!digest.success) {
								return null
							}

							if (foreignBasePath !== undefined && foreignHash !== undefined && blake3ToHex(foreignHash) === digest.data) {
								return foreignBasePath
							}

							return candidates.has(digest.data) ? target.path : null
						}

						const recordAsBackedUp = async (path: string): Promise<void> => {
							await recordHash(path, false)

							await cameraUploadState.deleteAbort(assetId)
						}

						// The hash has to cover the bytes that would actually be UPLOADED, and
						// convertHeic/compress rewrite them. With neither ENABLED the staged copy is
						// byte-identical to the asset, so the check runs here and saves the staging
						// copy too; otherwise it waits until the transforms have produced the real
						// payload, below. Hashing the original in that case would compare bytes that
						// are never sent.
						//
						// Deliberately keyed on the settings rather than on whether THIS asset would
						// actually be rewritten: a JPEG under an enabled convertHeic passes through
						// untouched, but predicting that here would put a second copy of
						// convertHeicToJpg's own eligibility rules on the correctness path. The cost
						// of being conservative is only that the check waits until after staging.
						const transformsUploadBytes = convertHeic || config.compress

						// Moves an upload that would replace another photo's file to a suffixed slot of the asset's own.
						const keepOffOtherFiles = (name: string): void => {
							if (
								target.suffix !== "" ||
								!replacesOtherFile(
									`${parentTreePath(localFile.originalPath)}/${name}`.toLowerCase(),
									localFile,
									cachedEntry,
									home !== null
								)
							) {
								return
							}

							for (const slot of collisionSlots({
								path: dedupTreeKey({ path: localFile.originalPath.toLowerCase(), ...keySettings }),
								name: localFile.info.filename,
								sortSec: Math.floor(effectiveCreationTimestamp(localFile.info) / 1000),
								...keySettings
							})) {
								if (slot.suffix !== "" && isFreeFor(localListing.tree, slot.path, localFile)) {
									target = slot

									return
								}
							}

							throw new Error(i18n.t("error_generic"))
						}

						if (!transformsUploadBytes) {
							keepOffOtherFiles(localFile.info.filename)
						}

						const assetPathInDestination = transformsUploadBytes ? null : await pathInDestination(assetFile)

						if (assetPathInDestination !== null) {
							remoteSkips++

							await recordAsBackedUp(assetPathInDestination)

							settled++

							return
						}

						// Bound the staged-on-disk set: without this, every pending delta
						// copied its full asset into filen-tmp before its upload got an SDK
						// slot, staging the whole camera roll at once. run() executes
						// deferred functions LIFO, so this release runs AFTER the tmp-file
						// cleanup registered below — the slot is freed only once the staged
						// bytes are gone, keeping disk usage truly bounded.
						await this.stagingMutex.acquire()

						defer(() => {
							this.stagingMutex.release()
						})

						// Last soft-stop checkpoint, and deliberately AFTER the acquire rather than
						// before it. This mutex serialises the pipeline, so waiting on it is where a
						// worker spends the most wall-clock without doing anything interruptible:
						// checking before the wait would let a worker that queued microseconds inside
						// the window go on to stage, transform and upload long after it closed.
						// Checking once the permit is actually in hand measures the moment the work
						// would really start. The release defer is already armed above, so returning
						// here hands the slot straight to the next waiter instead of stranding it.
						//
						// The ABORT arm is the live one here, and it is a foreground concern. A
						// background pass sizes its pool to the mutex so nothing ever parks, which
						// makes the window arm belt-and-braces (kept so the invariant does not
						// depend on those two constants staying equal). A FOREGROUND pass has the
						// wide pool and no deadline at all, so parking is normal — and on cancel()
						// (logout, or a newer sync superseding this one) a parked worker would
						// otherwise wake, copy the asset and run the full HEIC/compress transform,
						// none of it abort-aware, before no-oping at the upload. That is a whole
						// batch of pointless IO in front of logout's cancel-then-wipe.
						if (windowSpent() || abortController.signal.aborted) {
							return
						}

						// Create the staging tmp file WITH the original extension so that
						// compress() can pass the supported-extension gate (it checks
						// extname(file.uri) — a bare UUID with no extension always fails).
						const srcExt = extnameOf(localFile.info.filename).toLowerCase()
						const tmpFile = newTmpFile(`${randomUUID()}${srcExt}`)

						defer(() => {
							if (tmpFile.exists) {
								tmpFile.delete()
							}
						})

						if (tmpFile.exists) {
							tmpFile.delete()
						}

						await assetFile.copy(tmpFile)

						// A transform may wait for other full-size renders. One whose turn comes after the pass
						// stopped decodes nothing; the asset is then left for the next pass.
						let stoppedBeforeRender = false
						const stopRender = (): boolean => {
							stoppedBeforeRender ||= windowSpent() || abortController.signal.aborted

							return stoppedBeforeRender
						}

						// HEIC→JPG runs BEFORE compress so the two compose: convert at max
						// quality, then (optionally) compress for size. convertHeicToJpg
						// returns a SEPARATE tmp file, whose delete is registered before
						// compress() can throw.
						const convertedFile = convertHeic ? await convertHeicToJpg(tmpFile, stopRender) : tmpFile

						if (convertedFile !== tmpFile) {
							defer(() => {
								if (convertedFile.exists) {
									convertedFile.delete()
								}
							})
						}

						if (stoppedBeforeRender) {
							return
						}

						// compress() works in place, renaming the file when it was not a JPEG.
						const uploadFile = config.compress ? await this.compress(convertedFile, stopRender) : convertedFile

						if (uploadFile !== tmpFile && uploadFile !== convertedFile) {
							defer(() => {
								if (uploadFile.exists) {
									uploadFile.delete()
								}
							})
						}

						if (stoppedBeforeRender) {
							return
						}

						// When compress() rewrites the content to JPEG (e.g. .png → .jpg),
						// it renames the file to have a .jpg extension.  Mirror that rename
						// in the upload's `name` parameter so the remote filename and MIME
						// type stay consistent with the actual bytes.
						const uploadExt = FileSystem.Paths.extname(uploadFile.uri).toLowerCase()
						const plainUploadName =
							uploadExt !== "" && uploadExt !== srcExt
								? `${stripFilenameExtension(localFile.info.filename)}${uploadExt}`
								: localFile.info.filename

						if (transformsUploadBytes) {
							keepOffOtherFiles(plainUploadName)
						}

						// A collision member uploads under its collision-resolved name
						// (`name_<suffix>.ext`) so the remote listing's base key reproduces
						// this asset's local tree key — uploading the plain name would
						// silently REPLACE the base member as a new version (backend: same
						// name + same parent = new version). The suffix composes onto the
						// FINAL name, AFTER the compress extension rewrite, and adds only
						// [a-z0-9_-] characters, so it needs no sanitization beyond the
						// plain name's. Non-colliding assets keep their plain name.
						const uploadName =
							target.suffix.length > 0
								? `${stripFilenameExtension(plainUploadName)}${target.suffix}${extnameOf(plainUploadName)}`
								: plainUploadName

						// The transformed payload only exists now, so this is the earliest the check
						// can run for it. Re-encoding is not bit-reproducible in general, so a match
						// here is not guaranteed even for content that IS backed up — it costs one
						// hash and cancels the transfer whenever it does hit.
						const uploadPathInDestination = transformsUploadBytes ? await pathInDestination(uploadFile) : null

						if (uploadPathInDestination !== null) {
							remoteSkips++

							await recordAsBackedUp(uploadPathInDestination)

							settled++

							return
						}

						const parentDir = await this.ensureParentDirectoryExists({
							config,
							signal: abortController.signal,
							originalPath: localFile.originalPath
						})

						// Cancelled while this file was being prepared: transfers.upload() would start it under the
						// scope's fresh signal.
						if (scopeSignal.aborted) {
							unresolved++

							return
						}

						// `created` is effectiveCreationTimestamp — the SAME value the
						// dedup key suffix and the tree sort are derived from. NOTE:
						// the upload runs with EXIF-override ON, so the remote `meta.created`
						// can differ from this value (EXIF wins, by up to a zone's offset). Dedup stability
						// comes from the name-encoded collision suffix + the md5 content cache,
						// not from `meta.created` round-tripping (epoch 0 for both-null assets).
						const transferResult = await transfers.upload({
							localFileOrDir: uploadFile,
							parent: parentDir,
							signal: abortController.signal,
							name: uploadName,
							modified: localFile.info.modificationTime ?? localFile.info.creationTime ?? undefined,
							created: effectiveCreationTimestamp(localFile.info),
							background: params?.background ?? false,
							automatic: true
						})

						if (!transferResult) {
							// Null ⇔ the upload was aborted mid-flight. In a background run
							// that means the budget deadline / OS expiration killed it —
							// count it persistently: cancel() wipes the in-memory
							// failure counter and the next run may be a fresh process.
							if (params?.background && abortController.signal.aborted) {
								await cameraUploadState.setAbort(assetId, (cameraUploadState.getAbort(assetId) ?? 0) + 1)
							}

							unresolved++

							return
						}

						// Any completed upload proves the asset fits a window — forget its
						// background-abort history.
						await recordAsBackedUp(target.path)

						uploaded++
						settled++
					})

					if (!result.success) {
						unresolved++

						if (abortController.signal.aborted) {
							// Thrown-abort surface (staging copy / parent-dir creation aborted
							// before transfers.upload resolved null) — same persistent counting
							// as the null-return surface above.
							if (params?.background) {
								await cameraUploadState.setAbort(assetId, (cameraUploadState.getAbort(assetId) ?? 0) + 1)
							}

							return
						}

						this.uploadFailures.set(assetId, (this.uploadFailures.get(assetId) ?? 0) + 1)

						logger.error("cameraUpload", "Upload pipeline failed for asset", {
							assetId,
							filename: localFile.info.filename,
							error: result.error
						})

						useCameraUploadStore.getState().addError({
							error: result.error,
							assetId: localFile.info.id
						})
					}
				}
			}

			// The app was left and is active again, all before any upload: the cancel had nothing to stop, and
			// stopping now would only throw the listing away.
			if (scopeSignal.aborted && !cancelAllSignal.aborted && AppState.currentState === "active") {
				scopeSignal = transfers.scopeSignal(params?.background === true)
			}

			const uploadWorkers: Promise<void>[] = []
			const uploadWorkerCount = Math.min(
				params?.background ? BACKGROUND_UPLOAD_PIPELINE_CONCURRENCY : UPLOAD_PIPELINE_CONCURRENCY,
				deltas.length
			)
			const pipelineStart = performance.now()

			for (let workerIndex = 0; workerIndex < uploadWorkerCount; workerIndex++) {
				uploadWorkers.push(uploadWorker())
			}

			await Promise.all(uploadWorkers)

			const pipelinePayload = {
				deltas: deltas.length,
				hashed,
				shieldSkips,
				remoteSkips,
				durationMs: (performance.now() - pipelineStart).toFixed(2),
				background: params?.background === true
			}

			// Wall-clock is NOT the trigger — a pass that legitimately uploads for ten minutes is
			// healthy. The hash count is: each one is a full-file read, so past this many the pass is
			// IO-bound on the local disk before a single byte goes out. It no longer blocks the JS
			// thread (hashAsset), but it still says how much work the mtime shield failed to
			// absorb, which is what distinguishes a normal sync from one re-reading a whole library.
			//
			// It counts MD5 only, so it is a lower bound on reads: every delta that gets past the md5
			// comparison is hashed a second time with BLAKE3 for the remote content check. `remoteSkips`
			// is what that second read bought — uploads cancelled outright.
			if (hashed > SLOW_PIPELINE_WARN_HASHES) {
				logger.warn("cameraUpload", "Upload pass hashed a large number of assets", pipelinePayload)
			} else {
				logger.debug("cameraUpload", "Upload pass completed", pipelinePayload)
			}

			// Stamp completion of a real FOREGROUND pass (one that reached the upload pipeline).
			// Background passes are partial (bounded by the run's window) so they must NOT stamp — else they'd
			// suppress the next foreground pass that would finish the remaining uploads (mirrors
			// offlineSync, which only stamps non-background passes).
			// A pass that an unplug, mobile data or a cancelled transfer scope stopped clears the stamp, an
			// earlier pass's included: the sync that resumes the work must not be coalesced away. An aborted
			// one leaves it alone: cancel() has cleared it, and a successor may have completed since.
			if (!params?.background && !abortController.signal.aborted) {
				const stopped = stoppedUnplugged || stoppedOnCellular || (scopeSignal.aborted && (stoppedAtDeadline || unresolved > 0))

				this.lastCompletedAt = stopped ? 0 : Date.now()
			}

			// Lets the media trigger skip wakes for photos this pass already covered. Only a pass that
			// saw a clean listing and resolved ALL of it vouches for that: not one capped by maxUploads,
			// stopped at its deadline, aborted, built on a degraded listing whose gaps are not evidence of
			// anything, or left with a failed upload (`unresolved`), which the trigger must keep waking for.
			if (
				generationAtListing !== null &&
				deltas.length === eligibleDeltas.length &&
				unresolved === 0 &&
				!stoppedAtDeadline &&
				!abortController.signal.aborted &&
				!localListing.degraded &&
				!remoteListing.degraded
			) {
				commitMediaWatermark(generationAtListing, mediaTriggerConfigKey(config))
			}
		})

		// A foreground sync was requested (and dropped by the in-flight guard) while THIS background
		// pass ran — re-fire it now (fire-and-forget) so the user's foreground request isn't lost to the
		// single dropped AppState→active edge. Only the background pass that absorbed the request re-fires.
		//
		// Gated on the app ACTUALLY being active, which is the premise the re-fire rests on: it exists to
		// serve a user who is looking at the app, and it deliberately runs unbudgeted and uncapped. In a
		// headless wake there is no such user — the request can only have come from a foreground edge the
		// user has since left — and firing it there launches an unbounded pass with whatever is left of
		// the OS window, racing the offline phases for the reserve and getting cut mid-transfer. The flag
		// is cleared either way, so a stale request cannot leak into a later run; the next real
		// AppState→active edge re-triggers a foreground sync anyway.
		//
		// An aborted pass re-fires too: that is cancelBackground() (deadline, expiration); cancel() clears the
		// flag, and a cancelled pass that unwinds late must not take a request its successor absorbed. Not
		// after "cancel all", which nothing may undo at once.
		if (params?.background && this.foregroundRerunRequested && this.slotOwner === pass) {
			this.foregroundRerunRequested = false

			if (AppState.currentState === "active" && !cancelAllSignal.aborted) {
				this.sync().catch(e => logger.warn("cameraUpload", "deferred foreground sync after background pass failed", { error: e }))
			}
		}

		// A hard abort (deadline, expiration) usually lands while workers sit in a transfer, and they then
		// leave at the loop top without reaching a soft-stop checkpoint, so an abort counts too, but only
		// with work actually left: an abort after the last upload, during an early skip or during the
		// listing left nothing the pass knows of. And only after progress (see `incomplete` above).
		// An unplug stop is incomplete even before anything settled: the follow-up it asks for waits for
		// power (on Android, the media trigger's charge-wait relay), so it cannot repeat on its own.
		// Never after "cancel all": a follow-up would restart what the user just cancelled.
		const incomplete =
			!cancelAllSignal.aborted &&
			(stoppedUnplugged ||
				(settled > 0 && (stoppedAtDeadline || (abortController.signal.aborted && (deltasLeft || unresolved > 0)))))

		// Not from a cancelled pass that unwinds late: the line is its successor's by then.
		if (waitingForPower !== null && this.slotOwner === pass) {
			useCameraUploadStore.getState().setWaitingForPower(waitingForPower || (stoppedUnplugged && !replugged))
		}

		// What stopped the pass passed while it finished its in-flight uploads, and the sync that would resume
		// the work (sync.tsx: plug-in, leaving mobile data; the foreground edge) found this pass running and was
		// dropped, so pick it back up here. Never after a cancel (logout, a config change) or "cancel all".
		if (!params?.background && !abortController.signal.aborted && !cancelAllSignal.aborted && AppState.currentState === "active") {
			if (scopeSignal.aborted && (stoppedAtDeadline || unresolved > 0)) {
				// Left the app and came back.
				this.sync().catch(e => logger.warn("cameraUpload", "Sync after returning to the app failed", { error: e }))
			} else if ((stoppedUnplugged && replugged) || (stoppedOnCellular && reachability.getInterfaceType() !== "cellular")) {
				// Debounced, so a flapping connector or network cannot chain passes.
				this.scheduleResync()
			}
		}

		if (!result.success) {
			if (abortController.signal.aborted) {
				// Cancellation (deadline / user) is not a failure.
				return { success: true, uploaded, incomplete }
			}

			logger.error("cameraUpload", "Sync run failed unexpectedly", { error: result.error })

			useCameraUploadStore.getState().addError({
				error: result.error
			})

			// Surface the swallowed failure so the headless background task can record a camera-
			// phase failure in its run log instead of reporting Success (the OS discards the return, but
			// the persisted breadcrumb is the only field-diagnosable trace of a headless run).
			return { success: false, error: result.error, uploaded }
		}

		return {
			success: true,
			skipped: skipped ?? (stoppedOnCellular ? "cellularBlocked" : undefined),
			uploaded,
			incomplete,
			...(stoppedUnplugged ? { stoppedOffPower: true } : {})
		}
	}
}

const cameraUpload = new CameraUpload()

export function useCameraUploadConfig() {
	const [stored, setConfig] = useSecureStore<Config>(cameraUpload.secureStoreKey, DEFAULT_CONFIG)

	return { config: withConfigDefaults(stored), setConfig }
}

export default cameraUpload
