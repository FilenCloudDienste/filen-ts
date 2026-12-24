import * as FileSystem from "expo-file-system"
import logger from "@/lib/logger"
import type { DriveItem } from "@/types"
import {
	run,
	runOrThrow,
	Semaphore,
	KeyedSemaphores,
	dirnameOf,
	errorMessage,
	validateUuid,
	isListingDegraded,
	isNetworkClassErrorKind,
	isTlsVerificationErrorKind,
	type DeferFn
} from "@filen/shared"
import transfers from "@/features/transfers/transfers"
import { serialize, deserialize, serializeEquals } from "@/lib/serializer"
import auth from "@/lib/auth"
import {
	NonRootDir_Tags,
	AnyDirWithContext,
	AnySharedDir,
	AnySharedDirWithContext,
	ErrorKind,
	type FilenSdkErrorInterface
} from "@filen/sdk-rs"
import { unwrapFileMeta, unwrapDirMeta, unwrapAnyDirUuid, unwrappedDirIntoDriveItem, unwrappedFileIntoDriveItem } from "@/lib/sdkUnwrap"
import { ensureDirectory, sumLocalDirectoryFileBytes } from "@/lib/fsUtils"
import { ClearBarrier } from "@/lib/clearBarrier"
import { atomicWrite } from "@/lib/fsAtomic"
import { META_FILE_SUFFIX, metaFileName } from "@/lib/metaFile"
import { diskName } from "@/lib/diskName"
import { createCompletionGate } from "@/lib/completionGate"
import {
	parentCacheKey,
	directoryDriveItemToAnyDirWithContext,
	makeSyncError,
	createSyncErrorCollector,
	expectedFileSize,
	type OfflineParent,
	type OfflineUuidParent,
	type OfflineSyncError,
	type OfflineSyncErrorKind
} from "@/features/offline/offlineHelpers"
import {
	planTreeReconcile,
	uuidFromSyncTmpName,
	type LocalTreeEntry,
	type RemoteTreeEntry,
	type TreeOp
} from "@/features/offline/offlineSyncPlanner"
import { driveItemsQueryUpdate } from "@/features/drive/queries/useDriveItems.query"
import { isFileItem, isDirectoryItem } from "@/features/drive/driveSelectors"
import useOfflineStore from "@/features/offline/store/useOffline.store"
import {
	OFFLINE_VERSION,
	OFFLINE_PARENT_DIRECTORY,
	OFFLINE_DIRECTORY,
	OFFLINE_FILES_DIRECTORY,
	OFFLINE_DIRECTORIES_DIRECTORY,
	OFFLINE_INDEX_FILE
} from "@/lib/storageRoots"
import { toSignalOpts, createCompositeAbortSignal } from "@/lib/signals"
import { unwrapSdkError, sdkErrorPartsToHumanReadable } from "@/lib/sdkErrors"

export type Uuid = string

export type FileOrDirectoryOfflineMeta = {
	item: DriveItem
	parent: OfflineParent
	// Observed on-disk byte size, recorded ONLY when it diverged from the item's meta size at
	// verification time. Meta sizes are client-supplied at upload and untrustworthy (same class
	// as lastModified) — remote content can genuinely be shorter than its claimed size (e.g. a
	// crashed upload). The SDK downloads whatever chunks exist and reports success; this records
	// what it actually delivered so heals compare against delivered truth instead of
	// re-downloading (and re-failing) such files on every pass forever.
	diskSize?: number
}

export type DirectoryOfflineMeta = FileOrDirectoryOfflineMeta & {
	entries: Record<
		Uuid,
		{
			item: DriveItem
			// Raw root-relative listing path with leading "/" — original decrypted names,
			// NEVER decoded or encoded. Disk access is Paths.join(treeDir.uri, path).
			path: string
			// Same contract as FileOrDirectoryOfflineMeta.diskSize — present only for files
			// whose verified on-disk size diverges from their meta size.
			diskSize?: number
			// The remote bytes do not match the hash the file declares, so the SDK delivered nothing and
			// nothing is on disk. The same uuid can never be delivered: the entry is claimed, so that no
			// pass downloads it again, but every reader treats it as not stored.
			damaged?: true
		}
	>
}

export type OfflineEntry = {
	item: DriveItem
	parent: OfflineParent
}

export type Index = {
	files: Record<Uuid, OfflineEntry>
	directories: Record<Uuid, OfflineEntry>
}

type OfflineSizeStats = {
	size: number
	files: number
	dirs: number
}

type TreeEntry = DirectoryOfflineMeta["entries"][Uuid]

// Lookups derived from one parsed tree meta, built on first need. Parsed metas are never mutated
// (every write replaces the object), so a view keyed on the meta object cannot go stale.
type TreeView = {
	// Directory entries only, last write wins, tree root preset to "/".
	uuidToPath: Record<string, string>
	pathToItem: Record<string, DriveItem>
	// Entries grouped by dirname, each bucket in Object.keys order. Without damaged files, like every view.
	childrenByDir: Map<string, TreeEntry[]> | null
	// Totals per directory path, counting every entry whose dirname is that path or lies below it.
	subtreeStats: Map<string, OfflineSizeStats> | null
}

// Critical: When changing anything related to offline storage index/store/persistence format, bump OFFLINE_VERSION in storageRoots.ts to invalidate old caches and prevent potential issues from stale or incompatible data.
export const VERSION = OFFLINE_VERSION
export const DIRECTORY = OFFLINE_DIRECTORY
export const FILES_DIRECTORY = OFFLINE_FILES_DIRECTORY
export const DIRECTORIES_DIRECTORY = OFFLINE_DIRECTORIES_DIRECTORY
export const INDEX_FILE = OFFLINE_INDEX_FILE

// Spacing between two rewrites of the index file while stores and removals keep landing. A large index takes
// longer to rebuild, so the pause grows with the last rebuild, up to the maximum.
const INDEX_FLUSH_INTERVAL_MS = 1000
const INDEX_FLUSH_MAX_INTERVAL_MS = 30_000
const INDEX_FLUSH_DUTY_FACTOR = 20

// Up to this many missing files are downloaded one by one. Above it the directory download is used: one transfer
// row instead of many, at the price of a second listing and a hash of every stored file.
const SELECTIVE_DOWNLOAD_MAX_FILES = 16

// A certificate the connection could not verify counts too: a captive portal or an intercepting proxy is left behind.
function isConnectionFailureKind(kind: ErrorKind | undefined): boolean {
	return kind !== undefined && (isNetworkClassErrorKind(ErrorKind[kind]) || isTlsVerificationErrorKind(ErrorKind[kind]))
}

// Callbacks hand over the bare SDK error, unlike the wrapped one a rejected call throws.
function callbackErrorKind(error: FilenSdkErrorInterface): ErrorKind | undefined {
	try {
		return error.kind()
	} catch {
		return undefined
	}
}

// A name the SDK would also join onto a download directory.
function isSingleComponentName(item: DriveItem): boolean {
	const name = item.data.decryptedMeta?.name

	return name !== undefined && diskName(name) === name
}

// Whether a planned move takes its file or directory from a path that belongs to another remote entry (swapped or
// rotated names). When an earlier pass already moved but could not commit, the same plan runs again and moves the
// wrong bytes, so such a pass needs the directory download, which checks the content of every stored file.
function movesFromReusedPath(ops: readonly TreeOp[], remote: ReadonlyMap<string, RemoteTreeEntry>): boolean {
	const movedFrom = new Map<string, string>()

	for (const op of ops) {
		if (op.type === "move") {
			movedFrom.set(op.from, op.uuid)
		}
	}

	if (movedFrom.size === 0) {
		return false
	}

	for (const { uuid, path } of remote.values()) {
		const mover = movedFrom.get(path)

		if (mover !== undefined && mover !== uuid) {
			return true
		}
	}

	return false
}

// Whether the disk is already where the planned moves lead: an earlier pass moved but could not commit, so a file
// this tree does not claim sits at a destination while the source holds what came to that path since. The move
// would fail on every pass. A claim under another case counts too, if the disk answers for its spelling: on a
// case-insensitive volume it is the same file, elsewhere the claimed one is gone.
function movesAlreadyApplied(liveDirUri: string, ops: readonly TreeOp[], local: readonly LocalTreeEntry[]): boolean {
	const exists = (path: string): boolean =>
		new FileSystem.File(liveDirUri, path).exists || new FileSystem.Directory(liveDirUri, path).exists
	const sources = new Map<string, string>()
	// The claimed paths by their spelling without case, in which alone two entries of a tree never differ.
	let claimed: Map<string, string> | null = null

	for (const op of ops) {
		if (op.type !== "move") {
			continue
		}

		// Every mover has two ops: out of its path into a temp, then to its destination.
		const source = sources.get(op.uuid)

		if (source === undefined) {
			sources.set(op.uuid, op.from)

			continue
		}

		if (!exists(op.to) || !exists(source)) {
			continue
		}

		if (!claimed) {
			claimed = new Map()

			for (const { path, existsOnDisk } of local) {
				if (existsOnDisk) {
					claimed.set(normalizeNfcFast(path).toLowerCase(), path)
				}
			}
		}

		const claim = claimed.get(normalizeNfcFast(op.to).toLowerCase())

		if (claim === undefined || !exists(claim)) {
			return true
		}
	}

	return false
}

function indexHasItem(index: Index, item: DriveItem): boolean {
	return isDirectoryItem(item) ? Boolean(index.directories[item.data.uuid]) : Boolean(index.files[item.data.uuid])
}

// Root URIs are stable for the process lifetime — read the (native-backed) uri getters once
// instead of per call site in entry loops.
const FILES_DIRECTORY_URI = FILES_DIRECTORY.uri
const DIRECTORIES_DIRECTORY_URI = DIRECTORIES_DIRECTORY.uri

// NFC-normalize only when non-ASCII is present — String.normalize is expensive on Hermes and
// nearly all real paths are pure ASCII, for which it is the identity. The charCode scan is
// ~free by comparison.
function normalizeNfcFast(value: string): string {
	for (let i = 0; i < value.length; i++) {
		if (value.charCodeAt(i) > 127) {
			return value.normalize("NFC")
		}
	}

	return value
}

// dirname for RAW root-relative entry paths (always lead with "/", never end with one):
// "/a/b" → "/a", "/a" → "/". Replaces FileSystem.Paths.dirname + the "."/"" normalization in
// per-entry listing loops.
function rawPathDirname(path: string): string {
	const d = dirnameOf(path)

	return d === null || d === "" ? "/" : d
}

// The delivered size to record for freshly downloaded bytes: only when it diverges from the meta size,
// so thorough heals bless these bytes instead of re-downloading the same shortfall forever.
function deliveredDiskSize(item: DriveItem, dataFile: FileSystem.File): number | undefined {
	if (!dataFile.exists) {
		return undefined
	}

	const observedSize = dataFile.size ?? 0

	return observedSize !== expectedFileSize(item) ? observedSize : undefined
}

function writeStandaloneMeta(
	metaFile: FileSystem.File,
	{ item, parent, diskSize }: { item: DriveItem; parent: OfflineParent; diskSize: number | undefined }
): void {
	atomicWrite(
		metaFile,
		serialize({
			item,
			parent,
			...(diskSize !== undefined
				? {
						diskSize
					}
				: {})
		} satisfies FileOrDirectoryOfflineMeta)
	)
}

// Manages offline file/directory storage on device.
//
// Storage layout (v2):
//   offline/v{N}/files/{uuid}/{filename}        — standalone files (one data file + one .filenmeta)
//   offline/v{N}/directories/{uuid}/...         — directory trees (in-place reconciled download + one .filenmeta with entries map)
//   offline/v{N}/index                          — serialized Index of all stored items (rebuilt on mutation)
//
// Key concepts:
//   - "Standalone" items are stored individually under files/ or as a top-level directory.
//   - A stored directory's subtree is flattened into the .filenmeta `entries` map, keyed by entry
//     UUID. Each entry records its RAW root-relative listing path (leading "/", original decrypted
//     names — never decoded/encoded). Disk access is always Paths.join(treeDir.uri, entry.path);
//     expo-file-system handles percent-encoding internally.
//   - File UUIDs rotate on every content change (same uuid ⟹ identical bytes), so tree state is a
//     pure uuid set-diff — there are NO timestamp comparisons anywhere.
//   - reconcileTree() converges one stored tree onto its remote listing IN PLACE: rename/move/delete
//     local entries per the pure planner (offlineSyncPlanner), download the missing entries (a few
//     files one by one, otherwise ONE hash-idempotent directory download), verify (after downloads,
//     and end-to-end on thorough passes), and only then commit meta + index. The LOCAL view is index-only by default
//     (automatic passes trust the meta — no per-entry stats) and disk-verified when thorough: true
//     (user-explicit passes) or when leftover .sync-tmp-* temps prove a crashed pass. No staging,
//     no swap — a failed pass leaves disk state untouched, returns OfflineSyncErrors, and the next
//     pass re-converges. A no-op pass writes nothing (serialized-meta fixed point).
//   - The Index is the source of truth for "is this item offline?" queries and is rebuilt atomically.
//   - Standalone copies that overlap a stored tree (same UUID inside the tree) are removed on commit
//     (overlap dedup).
export class Offline {
	// indexMutex(1): serializes index read/write to prevent concurrent corruption.
	private readonly indexMutex = new Semaphore(1)
	private indexCache: Index | null = null
	// One-shot: the first render-time read before any rebuild seeds indexCache from disk.
	private indexWarmStarted = false
	// The in-memory index is ahead of INDEX_FILE: the next flush must write even when a rebuild finds the
	// in-memory index unchanged. Cleared only by a successful write.
	private indexFileBehind = false
	private indexFlushTimer: ReturnType<typeof setTimeout> | null = null
	private nextIndexFlushAt = 0
	private lastIndexRebuildMs = 0
	// storeMutex(3): allows up to 3 concurrent file/directory downloads while still bounding I/O. Taken only by
	// sections that download, and before the per-uuid lock: a section queued for a permit holds no lock, so a
	// removal waits only for a running download of the same item.
	private readonly storeMutex = new Semaphore(3)
	// storeItemMutexes: per-UUID Semaphore(1) lock serializing storeFile/storeDirectory/reconcileTree
	// for the same item. Without this, two concurrent store calls for the same UUID both pass the
	// isItemStored guard (cold cache) and race the destructive parent-directory delete/recreate, so
	// call B wipes call A's in-flight download target mid-transfer. Keyed by UUID so distinct items
	// still download concurrently up to storeMutex(3).
	private readonly storeItemMutexes = new KeyedSemaphores()
	// uuid → store sections running or queued for it. A store has no meta until it commits, so the
	// broken-entry scans leave these uuids out.
	private readonly activeSections = new Map<string, number>()
	// Aborted and replaced by cancel(). Every download captures the signal before it queues, so queued ones end too.
	private cancelController = new AbortController()
	// clearBarrier: serializes clearAll against in-flight storeFile/storeDirectory/reconcileTree/removeItem.
	private readonly clearBarrier = new ClearBarrier()
	private readonly listDirectoriesCache = new Map<string, Awaited<ReturnType<Offline["listDirectories"]>>>()
	private listFilesCache: Awaited<ReturnType<Offline["listFiles"]>> | null = null
	private listDirectoriesRecursiveCache: Awaited<ReturnType<Offline["listDirectoriesRecursive"]>> | null = null
	private readonly itemSizeCache = new Map<string, OfflineSizeStats>()
	private readonly treeViews = new WeakMap<DirectoryOfflineMeta, TreeView>()
	private readonly getLocalFileCache = new Map<string, FileSystem.File>()
	private directoriesEnsured = false
	private versionSweepDone = false
	// Parsed metas survive invalidateCaches: this class is the only writer, and every write or
	// delete of a meta drops just that uuid (invalidateTreeMeta / invalidateStandaloneMeta), so a
	// mutation never discards the multi-MB parses of unrelated trees. A read fills a cache only if
	// neither its key's generation nor metaEpoch (clearAll) moved while it was in flight.
	private readonly directoryMetaCache = new Map<string, DirectoryOfflineMeta>()
	// Caches null too: a missing or undecodable meta stays that way until this class writes it.
	private readonly standaloneMetaCache = new Map<string, FileOrDirectoryOfflineMeta | null>()
	private readonly metaGenerations = new Map<string, number>()
	private metaEpoch = 0
	private uuidToTopLevelCache: Map<string, string> | null = null
	// tree uuid → entry path → file uuid, for files a pass delivered but could not commit, so that the next pass
	// neither deletes nor downloads them again.
	private readonly uncommittedDownloads = new Map<string, Map<string, string>>()
	// In-flight reads shared by concurrent cold callers (startup rebuild + first sync pass) so each
	// multi-MB tree meta is parsed once. Dropped with the uuid's meta so later calls read fresh.
	private readonly directoryMetaReads = new Map<string, Promise<DirectoryOfflineMeta | null>>()
	private listFilesRead: Promise<OfflineEntry[]> | null = null
	private uuidToTopLevelBuild: Promise<Map<string, string>> | null = null
	// Monotonic count of cache invalidations — every disk mutation path calls invalidateCaches or, when
	// it touched files/ only, invalidateStandaloneCaches, so an unchanged counter proves the store is
	// byte-identical to the last in-process rebuild. Derived-cache fills capture it before their first
	// await and store only if it is unchanged, so a read that raced a commit never writes pre-commit data
	// back into the cleared cache.
	private mutationCounter = 0
	// Same, for mutations that touch a stored tree. The uuid→top-level map holds trees only.
	private treeMutationCounter = 0
	// mutationCounter value captured after the last FULL in-process index rebuild. -1 until the
	// first rebuild this session: an index loaded from disk is never trusted as rebuild-fresh
	// (it may be stale from a crashed previous session), so the first updateIndex always runs.
	private indexRebuildMutationCounter = -1

	public constructor() {
		this.ensureDirectories()
	}

	private ensureDirectories(): void {
		if (this.directoriesEnsured) {
			return
		}

		// Native FS create() can throw on disk full / IO / permission errors. Guard so a transient failure
		// does not propagate out of the module-scope `new Offline()` (which would brick module load) nor out
		// of synchronous callers. Leave directoriesEnsured=false on failure so the lazy per-operation
		// ensureDirectories() calls in storeFile/reconcileTree/updateIndex (which run inside run()) retry and
		// surface the error via their Result path.
		try {
			// The old-version sweep only ever needs to run once per process — stale v{N-1} dirs
			// cannot reappear at runtime, so it is deliberately NOT reset by invalidateCaches.
			if (!this.versionSweepDone) {
				if (OFFLINE_PARENT_DIRECTORY.exists) {
					for (const entry of OFFLINE_PARENT_DIRECTORY.list()) {
						if (entry instanceof FileSystem.Directory && entry.name !== `v${VERSION}`) {
							entry.delete()
						}
					}
				}

				this.versionSweepDone = true
			}

			// Both leaf directories existing implies the whole chain exists — the warm re-check
			// after every invalidateCaches costs 2 stats instead of stat + list + 3 stats.
			if (!FILES_DIRECTORY.exists || !DIRECTORIES_DIRECTORY.exists) {
				ensureDirectory(DIRECTORY)
				ensureDirectory(FILES_DIRECTORY)
				ensureDirectory(DIRECTORIES_DIRECTORY)
			}

			this.directoriesEnsured = true
		} catch (e) {
			logger.error("offline", "ensureDirectories failed", { error: e })
		}
	}

	/**
	 * Enter a per-uuid store section: clearBarrier → [storeMutex, downloads only] → per-uuid lock → ensureDirectories.
	 * This is the one lock order every store method takes (callers never hold the per-uuid lock when
	 * entering another section), so no deadlock is possible: whoever holds a uuid lock has everything it
	 * needs, so a permit holder waiting for that lock always gets it. Releases are registered on the caller's
	 * run() defer and so unwind in reverse. Argument validation stays in the caller, before this.
	 */
	private async enterStoreSection(defer: DeferFn, uuid: string, opts?: { storeMutex?: boolean }): Promise<void> {
		this.activeSections.set(uuid, (this.activeSections.get(uuid) ?? 0) + 1)

		defer(() => {
			const remaining = (this.activeSections.get(uuid) ?? 1) - 1

			if (remaining > 0) {
				this.activeSections.set(uuid, remaining)
			} else {
				this.activeSections.delete(uuid)
			}
		})

		await this.clearBarrier.enter()

		defer(() => {
			this.clearBarrier.leave()
		})

		if (opts?.storeMutex) {
			await this.storeMutex.acquire()

			defer(() => {
				this.storeMutex.release()
			})
		}

		defer(await this.storeItemMutexes.acquire(uuid))

		this.ensureDirectories()
	}

	/**
	 * Ends every running and queued store, reconcile and redownload as aborted. Does not latch: whatever starts
	 * afterwards runs normally.
	 */
	public cancel(): void {
		this.cancelController.abort()
		this.cancelController = new AbortController()
	}

	// Must be called before the caller's first await, so that a later cancel() reaches it while it queues.
	private captureAbort(signal: AbortSignal | undefined): {
		isAborted: () => boolean
		combinedSignal: (defer: DeferFn) => AbortSignal
	} {
		const cancelSignal = this.cancelController.signal

		return {
			isAborted: () => cancelSignal.aborted || signal?.aborted === true,
			combinedSignal: defer => {
				if (!signal) {
					return cancelSignal
				}

				const combined = createCompositeAbortSignal(cancelSignal, signal)

				defer(combined.dispose)

				return combined
			}
		}
	}

	// Heal-only removal: the caller saw the entry without a readable meta before it got the lock, and a store
	// holding the lock may have committed one since.
	private async removeStoredDirectory(rootUri: string, uuid: string): Promise<void> {
		await run(
			async defer => {
				await this.enterStoreSection(defer, uuid)

				const meta = await (rootUri === FILES_DIRECTORY_URI ? this.readStandaloneMeta(uuid) : this.readDirectoryMeta(uuid))

				if (meta !== null) {
					return
				}

				if (rootUri === FILES_DIRECTORY_URI) {
					const dir = new FileSystem.Directory(FileSystem.Paths.join(rootUri, uuid))

					if (dir.exists) {
						dir.delete()
					}

					this.invalidateStandaloneMeta(uuid)
					this.invalidateStandaloneCaches()
				} else {
					this.deleteTree(uuid)
					this.invalidateCaches()
				}
			},
			{
				throw: true
			}
		)
	}

	// Deletes directories/{uuid} and what is held in memory for that tree. The caller drops the derived caches.
	private deleteTree(uuid: string): boolean {
		const dir = new FileSystem.Directory(FileSystem.Paths.join(DIRECTORIES_DIRECTORY_URI, uuid))
		const existed = dir.exists

		if (existed) {
			dir.delete()
		}

		this.uncommittedDownloads.delete(uuid)
		this.invalidateTreeMeta(uuid)

		return existed
	}

	// Called after any mutation to offline storage. Drops every derived cache; the mutator drops
	// the parsed metas it touched itself (invalidateTreeMeta / invalidateStandaloneMeta).
	private invalidateCaches(): void {
		this.invalidateStandaloneCaches()

		this.treeMutationCounter++
		this.listDirectoriesCache.clear()
		this.listDirectoriesRecursiveCache = null
		this.uuidToTopLevelCache = null
		this.uuidToTopLevelBuild = null
	}

	// For mutations of files/ only: caches derived from the stored trees stay valid.
	private invalidateStandaloneCaches(): void {
		this.mutationCounter++
		this.listFilesCache = null
		this.itemSizeCache.clear()
		this.getLocalFileCache.clear()
		this.listFilesRead = null
		this.directoriesEnsured = false
	}

	private invalidateTreeMeta(uuid: string): void {
		this.directoryMetaCache.delete(uuid)
		this.directoryMetaReads.delete(uuid)
		this.bumpMetaGeneration(`d:${uuid}`)
	}

	private invalidateStandaloneMeta(uuid: string): void {
		this.standaloneMetaCache.delete(uuid)
		this.bumpMetaGeneration(`f:${uuid}`)
	}

	private bumpMetaGeneration(key: string): void {
		this.metaGenerations.set(key, (this.metaGenerations.get(key) ?? 0) + 1)
	}

	private invalidateAllMetas(): void {
		this.directoryMetaCache.clear()
		this.directoryMetaReads.clear()
		this.standaloneMetaCache.clear()
		this.metaGenerations.clear()
		this.uncommittedDownloads.clear()
		this.metaEpoch++
	}

	// Captured before a meta read's first await: true afterwards only if nothing invalidated the key.
	private metaReadGuard(key: string): () => boolean {
		const generation = this.metaGenerations.get(key)
		const epoch = this.metaEpoch

		return () => this.metaGenerations.get(key) === generation && this.metaEpoch === epoch
	}

	/**
	 * Read and cache a directory's .filenmeta file. Returns null if the file
	 * doesn't exist or can't be decoded.
	 */
	private readDirectoryMeta(topLevelUuid: string): Promise<DirectoryOfflineMeta | null> {
		const cached = this.directoryMetaCache.get(topLevelUuid)

		if (cached) {
			return Promise.resolve(cached)
		}

		const pending = this.directoryMetaReads.get(topLevelUuid)

		if (pending) {
			return pending
		}

		const read: Promise<DirectoryOfflineMeta | null> = this.readDirectoryMetaFromDisk(topLevelUuid).finally(() => {
			if (this.directoryMetaReads.get(topLevelUuid) === read) {
				this.directoryMetaReads.delete(topLevelUuid)
			}
		})

		this.directoryMetaReads.set(topLevelUuid, read)

		return read
	}

	private async readDirectoryMetaFromDisk(topLevelUuid: string): Promise<DirectoryOfflineMeta | null> {
		const isCurrent = this.metaReadGuard(`d:${topLevelUuid}`)
		const metaFile = new FileSystem.File(`${DIRECTORIES_DIRECTORY_URI}/${topLevelUuid}/${metaFileName(topLevelUuid)}`)
		const metaInfo = metaFile.info()

		if (!metaInfo.exists || (metaInfo.size ?? 0) === 0) {
			return null
		}

		const readResult = await run(async () => {
			const meta: DirectoryOfflineMeta = deserialize(await metaFile.text())

			if (Object.keys(meta).length === 0) {
				throw new Error("Directory meta file is empty")
			}

			// Reject metas whose item is a directory type but lack an entries object.
			// This can happen when a legacy or corrupt write serialized only {item, parent}
			// (a FileOrDirectoryOfflineMeta) instead of the required DirectoryOfflineMeta.
			// Treat as corrupt so the directory is re-downloaded rather than silently
			// returning an entries-less meta that breaks listDirectories and clearAll.
			if (isDirectoryItem(meta.item) && (meta.entries === undefined || meta.entries === null)) {
				throw new Error("Directory meta is missing entries — treating as corrupt")
			}

			return meta
		})

		if (!readResult.success) {
			logger.warn("offline", "readDirectoryMeta deserialize failed — treating as corrupt", {
				uuid: topLevelUuid,
				error: readResult.error
			})

			return null
		}

		if (isCurrent()) {
			this.directoryMetaCache.set(topLevelUuid, readResult.data)
		}

		return readResult.data
	}

	// Reads a standalone files/{uuid}/{uuid}.filenmeta — null when missing, empty, or undecodable.
	// Callers treat null as "no usable meta"; broken-entry handling lives in listBrokenStandaloneUuids.
	private async readStandaloneMeta(uuid: string): Promise<FileOrDirectoryOfflineMeta | null> {
		const cached = this.standaloneMetaCache.get(uuid)

		if (cached !== undefined) {
			return cached
		}

		const isCurrent = this.metaReadGuard(`f:${uuid}`)
		const meta = await this.readStandaloneMetaFromDisk(uuid)

		if (isCurrent()) {
			this.standaloneMetaCache.set(uuid, meta)
		}

		return meta
	}

	private async readStandaloneMetaFromDisk(uuid: string): Promise<FileOrDirectoryOfflineMeta | null> {
		const metaFile = new FileSystem.File(`${FILES_DIRECTORY_URI}/${uuid}/${metaFileName(uuid)}`)
		const metaInfo = metaFile.info()

		if (!metaInfo.exists || (metaInfo.size ?? 0) === 0) {
			return null
		}

		const readResult = await run(async () => {
			const meta: FileOrDirectoryOfflineMeta = deserialize(await metaFile.text())

			if (Object.keys(meta).length === 0) {
				throw new Error("Standalone meta file is empty")
			}

			return meta
		})

		if (!readResult.success) {
			logger.warn("offline", "readStandaloneMeta deserialize failed", { uuid, error: readResult.error })

			return null
		}

		return readResult.data
	}

	// Recorded delivered size for a stored standalone file (see FileOrDirectoryOfflineMeta.diskSize) —
	// null when the entry carries no record (no meta, or the size matched at verification time). The
	// sync heal consults this ONLY for files whose on-disk size already failed the meta-size compare,
	// so the extra meta read never lands on the healthy-file hot path.
	public async getStandaloneRecordedDiskSize(uuid: string): Promise<number | null> {
		const meta = await this.readStandaloneMeta(uuid)

		return meta?.diskSize ?? null
	}

	/**
	 * Build a map from any UUID (top-level or nested entry) to the top-level
	 * directory UUID that contains it. Used for O(1) lookups instead of
	 * scanning all top-level directories.
	 */
	private buildUuidToTopLevelIndex(): Promise<Map<string, string>> {
		if (this.uuidToTopLevelCache) {
			return Promise.resolve(this.uuidToTopLevelCache)
		}

		if (this.uuidToTopLevelBuild) {
			return this.uuidToTopLevelBuild
		}

		const build: Promise<Map<string, string>> = this.buildUuidToTopLevelIndexFromDisk().finally(() => {
			if (this.uuidToTopLevelBuild === build) {
				this.uuidToTopLevelBuild = null
			}
		})

		this.uuidToTopLevelBuild = build

		return build
	}

	private async buildUuidToTopLevelIndexFromDisk(): Promise<Map<string, string>> {
		const epoch = this.treeMutationCounter
		const index = new Map<string, string>()
		const topLevelEntries = DIRECTORIES_DIRECTORY.list()

		for (const topLevelEntry of topLevelEntries) {
			if (!(topLevelEntry instanceof FileSystem.Directory) || !validateUuid(topLevelEntry.name)) {
				continue
			}

			const meta = await this.readDirectoryMeta(topLevelEntry.name)

			if (!meta) {
				continue
			}

			// Map the top-level directory itself
			index.set(meta.item.data.uuid, topLevelEntry.name)

			// Map all nested entries
			for (const uuid in meta.entries) {
				const entry = meta.entries[uuid]

				if (entry && !entry.damaged) {
					index.set(entry.item.data.uuid, topLevelEntry.name)
				}
			}
		}

		if (epoch === this.treeMutationCounter) {
			this.uuidToTopLevelCache = index
		}

		return index
	}

	// Public entry point: participate in the clearBarrier so a concurrent clearAll() drains this
	// rebuild before it wipes the directory, and a new rebuild can't start mid-clear (without
	// this, a disk-scan-then-write here resurrects a stale index after the bytes are gone). The
	// in-barrier callers (reconcileTree / storeFile / removeItem) go through commitIndex() instead —
	// they ALREADY hold the barrier, and re-entering it here would deadlock a queued clearAll
	// (runExclusive waits for them to drain while they block on enter()). Also flushes what
	// commitIndex() left unwritten.
	public async updateIndex(): Promise<void> {
		await run(
			async defer => {
				await this.clearBarrier.enter()

				defer(() => {
					this.clearBarrier.leave()
				})

				await this.rebuildIndex()
			},
			{
				throw: true
			}
		)
	}

	// Index update of a store section that just mutated the disk, made while it still holds the clearBarrier.
	// The in-memory index is current when this resolves. The file is written at once when none was written
	// recently, otherwise by one shared trailing flush, so a bulk action does not rewrite the whole index per
	// item. `patch` edits a copy of the file entries; without one the in-memory index is rebuilt. With
	// `inMemoryOnly` the caller's pass writes the file at its end.
	// Never throws: a failed index write must not undo a stored item, and the metas are the truth.
	private async commitIndex(
		patch?: (files: Index["files"], uuidToTopLevel: ReadonlyMap<string, string>) => void,
		inMemoryOnly: boolean = false
	): Promise<void> {
		const result = await run(async () => {
			if (inMemoryOnly && patch !== undefined) {
				await this.patchIndexFiles(patch)

				return
			}

			const now = Date.now()

			if (now >= this.nextIndexFlushAt) {
				// Claimed before the first await, so concurrent commits take the deferred branch.
				this.nextIndexFlushAt = now + INDEX_FLUSH_INTERVAL_MS

				await this.rebuildIndex()

				this.spaceNextIndexFlush()

				return
			}

			const patched = patch !== undefined && (await this.patchIndexFiles(patch))

			if (!patched) {
				await this.rebuildIndex({ deferWrite: true })
			}

			this.scheduleIndexFlush()
		})

		if (!result.success) {
			logger.warn("offline", "Index update failed", { error: result.error })

			this.scheduleIndexFlush()
		}
	}

	// Under indexMutex, so it lands on top of a rebuild that scanned the disk earlier. False when there is no
	// in-memory index to patch. The map holds trees only: a file entry change never touches it.
	private async patchIndexFiles(patch: (files: Index["files"], uuidToTopLevel: ReadonlyMap<string, string>) => void): Promise<boolean> {
		return await this.indexMutex.withPermit(async () => {
			const uuidToTopLevel = await this.buildUuidToTopLevelIndex()

			if (!this.indexCache) {
				return false
			}

			const files = {
				...this.indexCache.files
			}

			patch(files, uuidToTopLevel)

			this.indexFileBehind = true
			this.setIndexCache({
				files,
				directories: this.indexCache.directories
			})

			return true
		})
	}

	private spaceNextIndexFlush(): void {
		this.nextIndexFlushAt =
			Date.now() +
			Math.min(INDEX_FLUSH_MAX_INTERVAL_MS, Math.max(INDEX_FLUSH_INTERVAL_MS, this.lastIndexRebuildMs * INDEX_FLUSH_DUTY_FACTOR))
	}

	private scheduleIndexFlush(): void {
		if (this.indexFlushTimer !== null) {
			return
		}

		this.indexFlushTimer = setTimeout(
			() => {
				this.indexFlushTimer = null
				this.nextIndexFlushAt = Date.now() + INDEX_FLUSH_INTERVAL_MS

				// updateIndex, not rebuildIndex: the timer holds no barrier. A failure is not retried here; the
				// file stays marked behind for the next commit or updateIndex.
				this.updateIndex()
					.then(() => {
						this.spaceNextIndexFlush()
					})
					.catch(e => {
						logger.warn("offline", "Index flush failed", { error: e })
					})
			},
			Math.min(INDEX_FLUSH_MAX_INTERVAL_MS, Math.max(0, this.nextIndexFlushAt - Date.now()))
		)
	}

	private dropIndexFlush(): void {
		if (this.indexFlushTimer !== null) {
			clearTimeout(this.indexFlushTimer)

			this.indexFlushTimer = null
		}
	}

	private writeIndexFile(index: Index): void {
		this.indexFileBehind = true

		atomicWrite(INDEX_FILE, serialize(index satisfies Index))

		this.indexFileBehind = false

		this.dropIndexFlush()
	}

	// Rebuild the index from the per-item metas (serialized by indexMutex) and write it, or with deferWrite
	// leave the file behind for the next flush. Does NOT take the clearBarrier — see updateIndex() above for
	// the public, barrier-participating entry point.
	private async rebuildIndex(opts?: { deferWrite?: boolean }): Promise<void> {
		await this.indexMutex.withPermit(async () => {
			const startedAt = Date.now()
			// Previous in-memory index — the fixed-point base for the index write below. It
			// survives invalidateCaches (only rebuildIndex, clearAll and readIndex assign it).
			const previousIndex = this.indexCache

			// NO-MUTATION SKIP: this process is the offline store's only writer and every
			// disk-mutation path bumps mutationCounter (via invalidateCaches). An unchanged
			// counter since the last FULL in-process rebuild proves this rebuild would produce
			// the identical index — skip the meta re-reads and write entirely. The first
			// updateIndex of a session never skips (indexRebuildMutationCounter starts -1), so
			// staleness left by a crashed previous session is rebuilt away. The file still has to
			// catch up when the in-memory index is ahead of it.
			if (previousIndex !== null && this.indexRebuildMutationCounter === this.mutationCounter) {
				this.ensureDirectories()

				await this.buildUuidToTopLevelIndex()

				if (this.indexFileBehind && !opts?.deferWrite) {
					this.writeIndexFile(previousIndex)
				}

				return
			}

			this.ensureDirectories()
			this.invalidateCaches()

			// A mutation landing mid-rebuild may not be reflected below, so it must not be covered by
			// this rebuild's no-mutation skip marker.
			const rebuildEpoch = this.mutationCounter
			const [files, directories] = await Promise.all([this.listFiles(), this.listDirectoriesRecursive()])
			const indexFiles: Index["files"] = {}
			const indexDirectories: Index["directories"] = {}

			const addToIndex = (target: Index["files"], entries: readonly OfflineEntry[]): void => {
				for (const { item, parent } of entries) {
					target[item.data.uuid] = {
						item,
						parent
					}
				}
			}

			addToIndex(indexFiles, files)
			addToIndex(indexDirectories, directories.directories)
			addToIndex(indexFiles, directories.files)

			const index: Index = {
				files: indexFiles,
				directories: indexDirectories
			}

			// Skip the (multi-MB at scale) serialize + atomic rewrite when the rebuilt index
			// structurally equals the previous one and the file is still on disk — it already
			// holds exactly this content. serializeEquals is conservative: any doubt falls
			// back to the write. Never while the file is behind: the previous index is then the
			// in-memory one, which says nothing about the file.
			const indexUnchanged =
				!opts?.deferWrite &&
				!this.indexFileBehind &&
				previousIndex !== null &&
				INDEX_FILE.info().exists &&
				serializeEquals(index, previousIndex)

			if (indexUnchanged) {
				// Structurally equal: no stored-offline answer can flip, so skip the selector re-runs.
				this.indexCache = index
			} else {
				this.setIndexCache(index)

				if (opts?.deferWrite) {
					this.indexFileBehind = true
				} else {
					this.writeIndexFile(index)
				}
			}

			// Eagerly warm uuidToTopLevelCache so the sync isItemTopLevelStoredSync
			// used by drive item menus returns a defined answer immediately after
			// boot. We just walked every top-level directory above; this re-reads their
			// meta but is the price for a clean cache invariant: "indexCache set
			// ⇒ uuidToTopLevelCache set".
			await this.buildUuidToTopLevelIndex()

			// Mark this rebuild as current — updateIndex calls with no interleaving mutation
			// take the no-mutation skip above.
			this.indexRebuildMutationCounter = rebuildEpoch
			this.lastIndexRebuildMs = Date.now() - startedAt
		})
	}

	// Every swap goes through here so useOfflineStore's stored-offline selectors re-run.
	private setIndexCache(index: Index | null): void {
		this.indexCache = index

		useOfflineStore.getState().bumpStoredVersion()
	}

	private async readIndex(): Promise<Index> {
		if (this.indexCache) {
			return this.indexCache
		}

		return await runOrThrow(() =>
			this.indexMutex.withPermit(async () => {
				if (this.indexCache) {
					return this.indexCache
				}

				this.ensureDirectories()

				const indexInfo = INDEX_FILE.info()

				if (!indexInfo.exists || (indexInfo.size ?? 0) === 0) {
					return {
						files: {},
						directories: {}
					} satisfies Index
				}

				const readResult = await run(async () => {
					const index: Index = deserialize(await INDEX_FILE.text())

					if (Object.keys(index).length === 0) {
						throw new Error("Index file is empty")
					}

					return index
				})

				if (readResult.success) {
					this.setIndexCache(readResult.data)

					return readResult.data
				}

				logger.warn("offline", "Index file corrupt — deleted and reset to empty", { error: readResult.error })

				if (INDEX_FILE.exists) {
					INDEX_FILE.delete()
				}

				return {
					files: {},
					directories: {}
				} satisfies Index
			})
		)
	}

	// Sync variant of isItemStored over the in-memory index, for render-time reads. Returns
	// undefined until the index is in memory; callers that prefer to err on "show the action"
	// treat undefined as "not known offline". The first such miss seeds the index from disk
	// (headless tasks never call this), so badges don't wait for a sync pass's rebuild.
	public isItemStoredSync(item: DriveItem): boolean | undefined {
		if (!this.indexCache) {
			if (!this.indexWarmStarted) {
				this.indexWarmStarted = true

				this.readIndex().catch(e => {
					logger.warn("offline", "Index warm read failed", { error: e })
				})
			}

			return undefined
		}

		return indexHasItem(this.indexCache, item)
	}

	// Synchronously checks whether an item is a TOP-LEVEL stored offline entry.
	// removeItem() only operates on top-level entries — nested files and dirs
	// inside a stored tree get removed when their top-level parent is removed,
	// not individually. updateIndex() flattens all nested items into
	// `index.files` / `index.directories`, so a plain isItemStored check would
	// return true for nested children too. This method consults the
	// uuid → top-level mapping to distinguish.
	//
	// Returns:
	//   true  — item itself is a top-level stored entry (safe to expose remove).
	//   false — item is either not stored, or is a nested child of a stored
	//           tree. Either way, removeItem is not the right action.
	//   undefined — caches not yet populated (the next index rebuild fills them).
	public isItemTopLevelStoredSync(item: DriveItem): boolean | undefined {
		if (!this.indexCache || !this.uuidToTopLevelCache) {
			return undefined
		}

		const uuid = item.data.uuid

		if (isFileItem(item)) {
			if (!this.indexCache.files[uuid]) {
				return false
			}

			// Standalone stored files aren't in the uuid→top-level map (it's built
			// from stored DIRECTORIES). Nested files are present and mapped to
			// their parent directory's uuid. So "not present" === top-level.
			return this.uuidToTopLevelCache.get(uuid) === undefined
		}

		if (!this.indexCache.directories[uuid]) {
			return false
		}

		// A top-level stored directory maps to itself in the uuid→top-level index.
		// A nested directory maps to its parent. Absent (cache built without this
		// directory) is also treated as top-level — guarded by indexCache check
		// above.
		const mapping = this.uuidToTopLevelCache.get(uuid)

		return mapping === undefined || mapping === uuid
	}

	public async isItemStored(item: DriveItem): Promise<boolean> {
		this.ensureDirectories()

		const index = await this.readIndex()

		// Warm uuidToTopLevelCache too — the sync isItemTopLevelStoredSync check
		// used by drive item menus depends on BOTH this cache AND indexCache.
		// Idempotent: short-circuits once populated.
		await this.buildUuidToTopLevelIndex()

		return indexHasItem(index, item)
	}

	// Keyed on the META, not the data file: one entry per uuid-named files/ dir with a readable,
	// non-empty file meta — REGARDLESS of whether the data file still exists. A standalone whose
	// bytes were deleted while its meta survived is still conceptually stored offline; listing it
	// routes it through the normal sync decision flow (the heal re-downloads missing bytes, gone
	// remotes get removed). Dirs with missing/empty/undecodable metas are listBrokenStandaloneUuids
	// territory.
	public listFiles(): Promise<OfflineEntry[]> {
		if (this.listFilesCache) {
			return Promise.resolve(this.listFilesCache)
		}

		if (this.listFilesRead) {
			return this.listFilesRead
		}

		const read: Promise<OfflineEntry[]> = this.listFilesFromDisk().finally(() => {
			if (this.listFilesRead === read) {
				this.listFilesRead = null
			}
		})

		this.listFilesRead = read

		return read
	}

	private async listFilesFromDisk(): Promise<OfflineEntry[]> {
		const epoch = this.mutationCounter

		this.ensureDirectories()

		const entries = FILES_DIRECTORY.list()
		const files: OfflineEntry[] = []

		await Promise.all(
			entries.map(async entry => {
				if (!(entry instanceof FileSystem.Directory) || !validateUuid(entry.name)) {
					return
				}

				const meta = await this.readStandaloneMeta(entry.name)

				if (!meta || !isFileItem(meta.item)) {
					return
				}

				files.push({
					item: meta.item,
					parent: meta.parent
				})
			})
		)

		if (epoch === this.mutationCounter) {
			this.listFilesCache = files
		}

		return files
	}

	// Scans FILES_DIRECTORY for standalone uuid-named directories whose meta file is missing, empty,
	// or undecodable while the directory itself still exists. Used by the sync top-level pass to
	// rebuild (own cloud) or remove (undecidable) broken standalone entries. hasDataFile reports
	// whether any non-.filenmeta file is present and dataFileSize its on-disk byte size (null when
	// absent) — together they decide rebuild (cheap meta rewrite, only around bytes at the EXPECTED
	// size) vs redownload (no bytes, or wrong-size residue that must never be blessed) in the heal.
	// An entry a store section is working on is not broken: its meta comes with the commit.
	public async listBrokenStandaloneUuids(): Promise<{ uuid: string; hasDataFile: boolean; dataFileSize: number | null }[]> {
		this.ensureDirectories()

		const broken: { uuid: string; hasDataFile: boolean; dataFileSize: number | null }[] = []
		// A listed uuid's meta was read successfully in this process, and every in-process mutation
		// either deletes its directory or rewrites the meta atomically, so re-reading it proves nothing.
		const knownReadable = this.listFilesCache ? new Set(this.listFilesCache.map(e => e.item.data.uuid)) : null

		for (const entry of FILES_DIRECTORY.list()) {
			if (!(entry instanceof FileSystem.Directory) || !validateUuid(entry.name)) {
				continue
			}

			if (knownReadable?.has(entry.name) || this.activeSections.has(entry.name)) {
				continue
			}

			if ((await this.readStandaloneMeta(entry.name)) !== null) {
				continue
			}

			let dataFileSize: number | null = null

			for (const inner of entry.list()) {
				if (inner instanceof FileSystem.File && !inner.name.endsWith(META_FILE_SUFFIX)) {
					dataFileSize = inner.size

					break
				}
			}

			broken.push({
				uuid: entry.name,
				hasDataFile: dataFileSize !== null,
				dataFileSize
			})
		}

		return broken
	}

	// Scans DIRECTORIES_DIRECTORY for uuid-named tree dirs whose meta file is missing, empty, or
	// undecodable while the tree dir itself still exists (readDirectoryMeta is the canonical
	// brokenness test — it is what every tree reader uses, incl. its entries-less rejection).
	// Used by the sync top-level pass to rebuild (own cloud, alive) or remove (trashed/deleted)
	// broken trees that nothing else lists: listDirectories skips meta-less dirs, so without this
	// scan an aborted/crashed partial tree would stay invisible on disk forever. No hasDataFile
	// distinction — reconcileTree's hash-idempotent download skips healthy bytes either way. Like
	// the standalone scan, it leaves out entries a store section is working on.
	public async listBrokenTreeUuids(): Promise<string[]> {
		this.ensureDirectories()

		const broken: string[] = []

		for (const entry of DIRECTORIES_DIRECTORY.list()) {
			if (!(entry instanceof FileSystem.Directory) || !validateUuid(entry.name) || this.activeSections.has(entry.name)) {
				continue
			}

			if ((await this.readDirectoryMeta(entry.name)) === null) {
				broken.push(entry.name)
			}
		}

		return broken
	}

	// Rewrites a stored tree root's meta {item, parent} while preserving its entries. Used by the
	// sync top-level pass for remote renames (meta item refresh) and moves (parent re-anchor) — the
	// on-disk tree itself is uuid-named and therefore name/location independent.
	public async updateTreeRootMeta({ uuid, item, parent }: { uuid: string; item: DriveItem; parent: OfflineParent }): Promise<void> {
		await run(
			async defer => {
				await this.enterStoreSection(defer, uuid)

				const existingMeta = await this.readDirectoryMeta(uuid)

				if (!existingMeta) {
					return
				}

				const metaFile = new FileSystem.File(FileSystem.Paths.join(DIRECTORIES_DIRECTORY.uri, uuid, metaFileName(uuid)))

				atomicWrite(
					metaFile,
					serialize({
						item,
						parent,
						entries: existingMeta.entries
					} satisfies DirectoryOfflineMeta)
				)

				this.invalidateTreeMeta(uuid)
				this.invalidateCaches()
			},
			{
				throw: true
			}
		)
	}

	// Deletes a standalone files/{uuid} directory directly by uuid. Used by the sync top-level pass
	// for BROKEN standalone entries (meta missing/undecodable) whose remote uuid turned out trashed
	// or permanently deleted — such dirs cannot be addressed as a DriveItem through removeItem.
	// NO index update — broken dirs were never indexed; callers batch one at the end of their pass.
	public async removeStandaloneDirectory(uuid: string): Promise<void> {
		await this.removeStoredDirectory(FILES_DIRECTORY_URI, uuid)
	}

	// Deletes a stored tree's directories/{uuid} directly by uuid. Used by the sync top-level pass
	// for BROKEN trees (meta missing/undecodable) whose remote uuid turned out trashed or
	// permanently deleted — such dirs cannot be addressed as a DriveItem through removeItem.
	// NO index update — broken trees were never indexed; callers batch one at the end of their pass.
	public async removeTreeDirectory(uuid: string): Promise<void> {
		await this.removeStoredDirectory(DIRECTORIES_DIRECTORY_URI, uuid)
	}

	// Renames a standalone stored file's data file in place (remote rename, same uuid ⟹ same bytes)
	// and rewrites its meta {item, parent}. The current data file is located as the single
	// non-.filenmeta file in files/{uuid}/ so a stale on-disk name from an older meta still gets
	// corrected. The meta rewrite does NOT require a data file: a bytes-missing standalone that was
	// moved/renamed remotely must still converge (meta parent/item updated; the heal redownloads
	// the bytes later) — requiring bytes here made the re-anchor no-op forever.
	public async renameStandaloneFile({ item, parent }: OfflineEntry): Promise<void> {
		await run(
			async defer => {
				if (!isFileItem(item)) {
					throw new Error("Item not of type file")
				}

				if (!item.data.decryptedMeta) {
					throw new Error("File missing decrypted meta")
				}

				const newName = diskName(item.data.decryptedMeta.name)

				await this.enterStoreSection(defer, item.data.uuid)

				const standaloneDir = new FileSystem.Directory(FileSystem.Paths.join(FILES_DIRECTORY.uri, item.data.uuid))

				if (!standaloneDir.exists) {
					return
				}

				let dataFile: FileSystem.File | null = null

				for (const entry of standaloneDir.list()) {
					if (entry instanceof FileSystem.File && !entry.name.endsWith(META_FILE_SUFFIX)) {
						dataFile = entry

						break
					}
				}

				// The data-file rename is best-effort on whatever bytes exist; the meta rewrite
				// below is the actual convergence contract and runs either way. NFC compare — iOS
				// lists names in NFD, and a raw compare would re-"rename" an umlaut-named file on
				// every pass.
				if (dataFile && normalizeNfcFast(dataFile.name) !== normalizeNfcFast(newName)) {
					dataFile.rename(newName)
				}

				const metaFile = new FileSystem.File(FileSystem.Paths.join(standaloneDir.uri, metaFileName(item.data.uuid)))

				// A rename never changes bytes (same uuid ⟹ same content) — carry the delivered-size
				// record so a meta-size-drifted file doesn't lose its blessing on rename.
				const priorDiskSize = (await this.readStandaloneMeta(item.data.uuid))?.diskSize

				writeStandaloneMeta(metaFile, {
					item,
					parent,
					diskSize: priorDiskSize
				})

				this.invalidateStandaloneMeta(item.data.uuid)
				this.invalidateStandaloneCaches()
			},
			{
				throw: true
			}
		)
	}

	// Converges one stored directory tree onto its remote listing IN PLACE. Also the initial-store
	// path (storeDirectory delegates here with initialStore: true).
	//
	//   1. Read the existing meta, then crash recovery with RESCUE: a leftover /.sync-tmp-{uuid}
	//      move temp whose uuid the current meta still claims and whose meta path is free on disk is
	//      moved back into place (bytes preserved — no re-download); occupied or unknown temps are
	//      deleted. ANY temp found is proof of a crashed mutation pass and escalates this pass to
	//      the disk-verified local view regardless of `thorough`.
	//   2. One bulk recursive remote listing → uuid → {item, raw path} map (Linked dirs excluded).
	//   3. Local view from the existing meta, two modes:
	//      - INDEX-ONLY (default — automatic passes): every meta entry is trusted as present on
	//        disk; zero per-entry stats. External deletion/corruption is detected only on thorough
	//        passes or at file-access time (accepted trade).
	//      - DISK-VERIFIED (thorough: true — user-explicit passes — or crash escalation): every
	//        entry stat-checked (file size mismatch counts as missing — truncation self-heal).
	//   4. Pure plan (offlineSyncPlanner): two-phase moves via tree-root temps + deletes (deletes are
	//      skipped while the listing is degraded by scan errors) — then execute.
	//      An earlier pass may have executed the same plan without committing. What it moved is then
	//      left in place, and the directory download of step 5 checks the content.
	//   5. Download the missing uuids: a few new files over a trusted tree one by one (every entry is
	//      checked on disk first, and absent or truncated ones join them), everything else with one
	//      in-place hash-idempotent directory download (which reads every stored file).
	//      Per-entry download errors fail the pass, except a content hash mismatch: the SDK can never
	//      deliver that uuid, so the entry commits marked `damaged` with a degraded error.
	//   6. Verify-after-download — stat every remote entry on disk, except those the check before
	//      single-file downloads found in place. Runs after EVERY download regardless of pass mode
	//      (it is what makes a committed meta trustworthy at write time) and on disk-verified passes
	//      even without one; an index-only pass that downloaded nothing changed no bytes and skips
	//      the stats. Then commit meta + index ONLY when every collected error is degraded: the
	//      listing markers (see below), a size mismatch, a content hash mismatch. Every other
	//      download error and every absent entry block. A rebuilt meta identical to the existing file
	//      skips the meta write/index update; a TRUE no-op pass (no download, readable meta) performs
	//      zero writes and no sweep.
	//   7. After a verified pass that downloaded or started with an unreadable meta — including a
	//      pure self-heal pass whose rebuilt meta is byte-identical — orphan sweep deletes physical
	//      paths the meta does not claim (incl. crashed .filendl partials).
	//
	// Degraded listings (scan errors, or listed files whose metas are unreadable): affected entries
	// are silently absent from the listing, so the delete phase is skipped AND the commit writes
	// the VERIFIED UNION — remote entries plus the still-on-disk existing-meta entries the skipped
	// delete phase preserved. Without the union, a PERMANENT scan error (e.g. a legacy
	// undecryptable nested meta) would block the commit forever: new files would re-download and
	// re-hash every pass yet never enter the meta (an eternal-resync relative). Degraded markers
	// carry `degraded: true` and bubble to the caller on every pass, commit or not.
	//
	// Failure policy: no deletions on errors, meta/index never advance on a failed pass. The one
	// exception is an initial store with NO readable prior meta — its partial tree is deleted and
	// the first NON-degraded error is thrown (UI alerts); a degraded-only initial store commits and
	// succeeds. An initial store over a readable committed meta (e.g. a concurrent store that lost
	// the per-uuid lock race) keeps state and returns the errors like a sync pass; storeDirectory
	// surfaces non-degraded ones by throwing without deleting. Aborts are silent (no throw, no
	// error entries beyond already-collected degraded markers) and keep committed state — except an
	// aborted initial store with no readable prior meta, whose meta-less partial tree is deleted so
	// it is not stranded as a broken tree the next sync pass would pointlessly resurrect.
	//
	// The caller's view of the entry may be stale by the time the lock is held: without initialStore a
	// tree whose directory is gone was removed meanwhile and stays removed, and onlyIfBroken (the
	// heal) leaves a tree alone whose meta became readable.
	//
	// onIncomplete fires at most once, when the listing or a download failed for a network reason or
	// the pass was aborted: the tree may not match the remote and nothing is wrong with it.
	public async reconcileTree({
		directory,
		parent,
		skipIndexUpdate,
		initialStore,
		thorough,
		background,
		onlyIfBroken,
		onIncomplete,
		signal
	}: {
		directory: DriveItem
		parent: OfflineParent
		skipIndexUpdate?: boolean
		initialStore?: boolean
		thorough?: boolean
		background?: boolean
		onlyIfBroken?: boolean
		onIncomplete?: () => void
		signal?: AbortSignal
	}): Promise<OfflineSyncError[]> {
		const { isAborted, combinedSignal } = this.captureAbort(signal)
		let incomplete = false
		const markIncomplete = (): void => {
			if (!incomplete) {
				incomplete = true

				onIncomplete?.()
			}
		}

		const result = await run(async defer => {
			if (!isDirectoryItem(directory)) {
				throw new Error("Item not of type directory")
			}

			if (!directory.data.decryptedMeta) {
				throw new Error("Directory missing decrypted meta")
			}

			const topLevelUuid = directory.data.uuid
			const directoryName = directory.data.decryptedMeta.name

			await this.enterStoreSection(defer, topLevelUuid, { storeMutex: true })

			const { errors, push: pushError } = createSyncErrorCollector()

			if (isAborted()) {
				markIncomplete()

				return errors
			}

			const treeError = (kind: OfflineSyncErrorKind, message: string, degraded?: boolean): OfflineSyncError =>
				makeSyncError({
					itemUuid: topLevelUuid,
					topLevelUuid,
					name: directoryName,
					itemType: directory.type,
					kind,
					message,
					degraded
				})

			const liveDir = new FileSystem.Directory(FileSystem.Paths.join(DIRECTORIES_DIRECTORY_URI, topLevelUuid))
			// CRITICAL encoding contract: every disk access that carries a RAW entry path MUST pass
			// that path as a SEPARATE Paths.join / File / Directory constructor argument. expo's
			// (patched — see the expo-file-system patch in patches/) encodePathChars runs ONLY on
			// rest arguments; pre-joining a raw name into one string bypasses it, so names with
			// `[ ] ^ |` reach the native layer raw and every stat misses ("Missing on disk after
			// sync" — regression 2026-06-11, guarded by offlineUriEncoding.test.ts). Direct
			// concatenation with liveDirUri is only allowed for provably URI-safe segments
			// (uuids + fixed ASCII suffixes), where encoding is the identity.
			const liveDirUri = liveDir.uri

			if (!initialStore && !liveDir.exists) {
				return errors
			}

			if (onlyIfBroken && (await this.readDirectoryMeta(topLevelUuid)) !== null) {
				return errors
			}

			const abortSignal = combinedSignal(defer)

			ensureDirectory(liveDir)

			// Prior state, captured at pass entry — BEFORE tmp crash recovery, whose rescue needs the
			// meta's claimed paths. The existing meta is both the local-view source and the
			// failure-policy discriminator: a readable meta means a committed tree exists on disk.
			// An unreadable meta yields an empty local view — the hash-idempotent download skips
			// healthy bytes and the meta is rebuilt from the listing (near-free repair).
			const existingMeta = await this.readDirectoryMeta(topLevelUuid)
			const metaWasUnreadable = existingMeta === null && !initialStore
			const metaFile = new FileSystem.File(`${liveDirUri}/${metaFileName(topLevelUuid)}`)
			const existingEntries = existingMeta?.entries ?? {}

			// Crash recovery with RESCUE: a previous pass that died mid-move can leave /.sync-tmp-{uuid}
			// extraction temps at the tree root. A temp whose uuid the CURRENT meta still claims and
			// whose meta path is free on disk is moved back into place (bytes preserved — no
			// re-download); occupied or unknown temps are deleted (the hash-idempotent download
			// restores their bytes). ANY temp is proof of a crashed mutation pass, so the meta cannot
			// be trusted — escalate this pass to the disk-verified local view below.
			let crashEscalation = false

			for (const entry of liveDir.list()) {
				// Uuid-validated: a real user file named ".sync-tmp-<not a uuid>" is NOT residue —
				// deleting it here churned delete/re-download forever (and escalated every pass).
				const tmpUuid = uuidFromSyncTmpName(entry.name)

				if (tmpUuid === null) {
					continue
				}

				crashEscalation = true

				const claimedEntry = existingEntries[tmpUuid]

				if (claimedEntry) {
					const destinationUri = FileSystem.Paths.join(liveDirUri, claimedEntry.path)

					if (!new FileSystem.File(destinationUri).exists && !new FileSystem.Directory(destinationUri).exists) {
						const destinationParent = new FileSystem.Directory(FileSystem.Paths.dirname(destinationUri))

						ensureDirectory(destinationParent)

						if (entry instanceof FileSystem.Directory) {
							// moveSync, NOT move: move() is async since expo-file-system 56 and this
							// loop's continuation assumes the relocation already happened.
							entry.moveSync(new FileSystem.Directory(destinationUri))
						} else {
							entry.moveSync(new FileSystem.File(destinationUri))
						}

						continue
					}
				}

				entry.delete()
			}

			if (crashEscalation) {
				// The physical tree changed (rescued moves) or at minimum held crash residue — drop
				// derived caches.
				logger.warn("offline", "Crash recovery: .sync-tmp residue found — escalating to disk-verified pass", { uuid: topLevelUuid })

				this.invalidateTreeMeta(topLevelUuid)
				this.invalidateCaches()
			}

			// Local-view mode for this pass: disk-verified on user-explicit thorough
			// passes and on crash escalation, index-only (meta-trusting) otherwise. Declared here
			// because the pre-materialization fixed-point check below keys off it.
			const thoroughLocalView = thorough === true || crashEscalation

			// Initial-store failure policy: a user-initiated FIRST store (no readable prior meta) has
			// no prior state worth keeping, so a FATALLY failed pass (any non-degraded error) deletes
			// the partial tree and throws (UI alerts as today). Degraded-only error sets do not count
			// as failure — they commit below and the store succeeds. When a readable meta exists, this
			// pass runs over a COMMITTED tree — e.g. a concurrent initial store that passed the
			// read-only guards, then lost the per-uuid lock race against a pass that already committed
			// — and deleting would destroy it. Such failures keep state and return the collected
			// errors like a sync pass instead.
			const finish = (collected: OfflineSyncError[]): OfflineSyncError[] => {
				const fatal = collected.filter(error => error.degraded !== true)

				if (initialStore && fatal.length > 0 && existingMeta === null) {
					this.deleteTree(topLevelUuid)
					this.invalidateCaches()

					logger.error("offline", "Initial directory store failed — partial tree deleted", {
						uuid: topLevelUuid,
						fatalCount: fatal.length,
						firstError: fatal[0]?.message
					})

					throw new Error(fatal[0]?.message ?? "Storing directory offline failed")
				}

				return collected
			}

			// Abort policy: silent — no throw, never an error entry, committed state untouched. The
			// one cleanup: an aborted INITIAL store with no readable prior meta deletes its partial
			// tree, otherwise the invisible meta-less directories/{uuid}/ would linger as a broken
			// tree that the next sync pass needlessly re-downloads (and effectively resurrects a
			// store the user chose to abort).
			const finishAborted = (): OfflineSyncError[] => {
				markIncomplete()

				if (initialStore && existingMeta === null) {
					this.deleteTree(topLevelUuid)
					this.invalidateCaches()
				}

				return errors
			}

			// Remote listing — one bulk recursive metadata fetch. Listing paths are RAW root-relative
			// original decrypted names; we only prefix "/" and never decode/encode them.
			if (isAborted()) {
				return finishAborted()
			}

			const sdkClients = await run(async () => auth.getSdkClients())

			if (isAborted()) {
				return finishAborted()
			}

			if (!sdkClients.success) {
				throw sdkClients.error
			}

			const { authedSdkClient } = sdkClients.data
			const remoteDir = directoryDriveItemToAnyDirWithContext(directory)

			if (!remoteDir || typeof remoteDir === "string") {
				throw new Error("Cannot resolve directory context for the remote listing")
			}

			const scanErrors: FilenSdkErrorInterface[] = []

			const listingResult = await run(async () =>
				authedSdkClient.listDirRecursiveWithPaths(
					remoteDir,
					{
						onProgress() {
							// Noop
						}
					},
					{
						onErrors(errs) {
							scanErrors.push(...errs)
						}
					},
					toSignalOpts(abortSignal)
				)
			)

			if (!listingResult.success) {
				if (isAborted()) {
					// The threaded signal aborted the listing itself — same silent-abort policy as
					// the ops/download abort paths below, not a listing failure.
					return finishAborted()
				}

				if (isConnectionFailureKind(unwrapSdkError(listingResult.error)?.kind())) {
					markIncomplete()
				}

				pushError(treeError("listing", errorMessage(listingResult.error)))

				return finish(errors)
			}

			if (scanErrors.some(error => isConnectionFailureKind(callbackErrorKind(error)))) {
				markIncomplete()
			}

			// FAST FIXED POINT — the dominant pass in practice (nothing changed remotely): an
			// index-only, non-degraded pass over a committed tree whose listing matches the
			// existing meta exactly needs NO remote map, NO local view, NO plan, NO serialize and
			// NO meta-text read. One walk over the raw listing against the existing entries
			// decides it; ANY doubt (mismatch, unreadable meta, scan error, thorough/crash pass)
			// falls through to the full reconcile below. serializeEquals is conservative — false
			// positives are impossible.
			if (!initialStore && !metaWasUnreadable && !thoroughLocalView && scanErrors.length === 0) {
				let matched = 0
				let mismatch = false

				for (const { dir, path } of listingResult.data.dirs) {
					if (dir.tag === NonRootDir_Tags.Linked) {
						// Excluded from the remote view — committed metas never contain Linked
						// entries either.
						continue
					}

					const unwrapped = unwrapDirMeta(dir.inner[0])
					const existing = existingEntries[unwrapped.uuid]

					// Path compare without the `/${path}` allocation: existing paths carry the
					// leading "/" the listing paths lack.
					if (
						!existing ||
						existing.path.length !== path.length + 1 ||
						existing.path.charCodeAt(0) !== 47 ||
						!existing.path.endsWith(path) ||
						!serializeEquals(existing.item, unwrappedDirIntoDriveItem(unwrapped))
					) {
						mismatch = true

						break
					}

					matched++
				}

				if (!mismatch) {
					for (const { file, path } of listingResult.data.files) {
						const unwrapped = unwrapFileMeta(file)

						if (!unwrapped.meta) {
							// Unreadable listed meta degrades the pass — slow path territory.
							mismatch = true

							break
						}

						const existing = existingEntries[unwrapped.file.uuid]

						if (
							!existing ||
							existing.path.length !== path.length + 1 ||
							existing.path.charCodeAt(0) !== 47 ||
							!existing.path.endsWith(path) ||
							!serializeEquals(existing.item, unwrappedFileIntoDriveItem(unwrapped))
						) {
							mismatch = true

							break
						}

						matched++
					}
				}

				if (!mismatch && matched === Object.keys(existingEntries).length) {
					// True no-op: zero writes, no sweep — same exit as the serialized fixed point.
					return errors
				}
			}

			const remote = new Map<
				string,
				RemoteTreeEntry & {
					item: DriveItem
				}
			>()

			for (const { dir, path } of listingResult.data.dirs) {
				if (dir.tag === NonRootDir_Tags.Linked) {
					continue
				}

				const unwrapped = unwrapDirMeta(dir.inner[0])

				remote.set(unwrapped.uuid, {
					uuid: unwrapped.uuid,
					item: unwrappedDirIntoDriveItem(unwrapped),
					path: `/${path}`,
					isDirectory: true
				})
			}

			// Listed files whose metas cannot be read are dropped from the remote map (no readable
			// name/size to verify against) — but their LOCAL copies must not be deleted because of
			// it, so any drop degrades the pass exactly like a scan error.
			let unreadableListedFiles = 0

			for (const { file, path } of listingResult.data.files) {
				const unwrapped = unwrapFileMeta(file)

				if (!unwrapped.meta) {
					unreadableListedFiles++

					continue
				}

				remote.set(unwrapped.file.uuid, {
					uuid: unwrapped.file.uuid,
					item: unwrappedFileIntoDriveItem(unwrapped),
					path: `/${path}`,
					isDirectory: false
				})
			}

			// Local view from the existing meta (read at pass entry above), two modes:
			//   - INDEX-ONLY (default — automatic passes): every meta entry is TRUSTED as present on
			//     disk. Zero per-entry File/Directory constructions in this phase — the dominant
			//     local cost for big trees. Externally deleted/corrupted bytes are detected only on
			//     thorough passes or at file-access time (accepted trade).
			//   - DISK-VERIFIED (thorough passes — user-explicit triggers — or crash escalation):
			//     every entry is stat-checked; a file whose on-disk size diverges from its meta size
			//     counts as missing so the download heals truncation for free.
			const local: LocalTreeEntry[] = []

			for (const uuid in existingEntries) {
				const entry = existingEntries[uuid]

				if (!entry) {
					continue
				}

				if (!thoroughLocalView) {
					local.push({
						uuid,
						path: entry.path,
						isDirectory: isDirectoryItem(entry.item),
						existsOnDisk: true
					})

					continue
				}

				if (isDirectoryItem(entry.item)) {
					local.push({
						uuid,
						path: entry.path,
						isDirectory: true,
						existsOnDisk: new FileSystem.Directory(liveDirUri, entry.path).exists
					})
				} else {
					// One info() call per file — exists + size in a single native hop instead of two.
					const dataFileInfo = new FileSystem.File(liveDirUri, entry.path).info()
					// Compare against the recorded delivered size when the entry carries one — for
					// meta-size-drifted remotes the meta size can NEVER match disk, and comparing
					// against it would re-mark the entry missing (and re-download it) every
					// thorough pass forever.
					const expectedSize = entry.diskSize ?? expectedFileSize(entry.item)

					// A damaged entry is absent by design: counting it as missing would download it, and
					// fail, every thorough pass.
					local.push({
						uuid,
						path: entry.path,
						isDirectory: false,
						existsOnDisk: dataFileInfo.exists ? (dataFileInfo.size ?? 0) === expectedSize : entry.damaged === true
					})
				}
			}

			// Scan errors and unreadable listed file metas mean entries can be silently absent from
			// the listing — deleting on that basis would destroy good local copies, so the plan skips
			// deletions for this pass (moves and downloads still apply; deletions resume once the
			// listing is clean). The pass is marked DEGRADED: the commit below still advances using
			// the verified union so a permanent scan error can never block the meta forever.
			const listingDegraded = isListingDegraded({
				scanErrors: scanErrors.length,
				unreadableListedFiles
			})
			const plan = planTreeReconcile({
				remote,
				local,
				allowDeletes: !listingDegraded
			})

			// Expected ON-DISK path for a remote entry this pass. With deferred moves (degraded
			// destination collisions — plan.deferredMoves) an entry's disk location is the
			// planner's finalPath for it: deferred movers and the subtrees riding inside them
			// stayed put, so their REMOTE paths would lie about the disk in both the verify stats
			// and the committed meta. Entries the plan classified MISSING are exempt — the
			// download places them at their remote paths regardless of any stale meta path.
			// Without deferrals every surviving entry's final path lands exactly on its remote
			// path, so the remote path is used directly.
			const missingSet = new Set(plan.missingUuids)
			const expectedDiskPath = (uuid: string, remotePath: string): string => {
				if (plan.deferredMoves.length === 0 || missingSet.has(uuid)) {
					return remotePath
				}

				return existingEntries[uuid] ? (plan.finalPaths.get(uuid) ?? remotePath) : remotePath
			}

			if (listingDegraded) {
				const reasons: string[] = []

				if (scanErrors.length > 0) {
					reasons.push(`${scanErrors.length} scan error(s)`)
				}

				if (unreadableListedFiles > 0) {
					reasons.push(`${unreadableListedFiles} listed file(s) with unreadable metadata`)
				}

				pushError(treeError("listing", `Remote listing degraded (${reasons.join(", ")}) — skipped deletions for this pass`, true))
			}

			const uncommitted = this.uncommittedDownloads.get(topLevelUuid)

			if (uncommitted) {
				for (const [path, uuid] of uncommitted) {
					if (remote.get(uuid)?.path !== path) {
						uncommitted.delete(path)
					}
				}
			}

			// The meta still claims what an uncommitted download replaced, so the plan deletes that path again.
			const holdsUncommitted = (path: string, isDirectory: boolean): boolean => {
				if (!uncommitted) {
					return false
				}

				if (!isDirectory) {
					return uncommitted.has(path)
				}

				for (const uncommittedPath of uncommitted.keys()) {
					if (uncommittedPath.startsWith(`${path}/`)) {
						return true
					}
				}

				return false
			}

			// Then nothing is moved or deleted: the directory download keeps every file that is right, fetches the
			// rest, and the orphan sweep removes what is left over.
			const alreadyApplied = !listingDegraded && movesAlreadyApplied(liveDirUri, plan.ops, local)

			// Execute the planned local mutations. All remote-truth-following and idempotent — safe
			// even when the pass later fails, since the next pass re-converges from disk state.
			const opsResult = await run(async () => {
				for (const op of alreadyApplied ? [] : plan.ops) {
					if (isAborted()) {
						return false
					}

					if (op.type === "move") {
						const destinationUri = FileSystem.Paths.join(liveDirUri, op.to)
						const destinationParent = new FileSystem.Directory(FileSystem.Paths.dirname(destinationUri))

						ensureDirectory(destinationParent)

						if (op.isDirectory) {
							const from = new FileSystem.Directory(liveDirUri, op.from)

							if (from.exists) {
								// moveSync — see above: the op replay depends on the move having landed.
								from.moveSync(new FileSystem.Directory(destinationUri))
							}
						} else {
							const from = new FileSystem.File(liveDirUri, op.from)

							if (from.exists) {
								from.moveSync(new FileSystem.File(destinationUri))
							}
						}

						continue
					}

					if (holdsUncommitted(op.path, op.isDirectory)) {
						continue
					}

					if (op.isDirectory) {
						const target = new FileSystem.Directory(liveDirUri, op.path)

						if (target.exists) {
							target.delete()
						}
					} else {
						const target = new FileSystem.File(liveDirUri, op.path)

						if (target.exists) {
							target.delete()
						}
					}
				}

				return true
			})

			if (plan.ops.length > 0) {
				// The physical tree (possibly) changed underneath the existing meta — drop derived caches.
				this.invalidateTreeMeta(topLevelUuid)
				this.invalidateCaches()
			}

			if (!opsResult.success) {
				pushError(treeError("store", errorMessage(opsResult.error)))

				return finish(errors)
			}

			if (!opsResult.data) {
				// Aborted mid-ops — leftover temps are cleaned up on the next pass's entry.
				return finishAborted()
			}

			// Files whose bytes this pass found not to match their declared hash.
			const damagedUuids = new Set<string>()

			const pushDownloadError = (
				remoteEntry: (RemoteTreeEntry & { item: DriveItem }) | null,
				errorKind: ErrorKind | undefined,
				message: string
			): void => {
				if (isConnectionFailureKind(errorKind)) {
					markIncomplete()
				}

				const damaged = remoteEntry !== null && errorKind === ErrorKind.ContentHashMismatch

				if (damaged) {
					damagedUuids.add(remoteEntry.uuid)

					// Warned about when it was marked.
					if (existingEntries[remoteEntry.uuid]?.damaged) {
						return
					}
				}

				pushError(
					makeSyncError({
						itemUuid: remoteEntry?.uuid ?? topLevelUuid,
						topLevelUuid,
						name: remoteEntry?.item.data.decryptedMeta?.name ?? directoryName,
						itemType: remoteEntry?.item.type ?? directory.type,
						kind: "download",
						...(damaged
							? {
									degraded: true,
									message: sdkErrorPartsToHumanReadable({
										kind: errorKind,
										serverMessage: undefined,
										innerMessage: undefined
									})
								}
							: {
									message
								})
					})
				)
			}

			const downloadParams = {
				background: background ?? false,
				// Work of a sync pass, which repeats it by itself.
				automatic: initialStore ? undefined : true,
				signal: abortSignal
			}

			// Download missing/changed entries. A few new files over a trusted, cleanly listed tree are
			// fetched one by one; the directory download lists the tree again and hashes every stored
			// file, so it is kept for passes that need that repair and for large sets.
			let downloadRan = false
			// Entries a selective download checked on disk before it ran; the verify below skips them.
			let checked: ReadonlyMap<string, number | null> = new Map()
			// Missing files a directory download did not report: whatever is at their path is the remote content.
			const confirmedUuids = new Set<string>()

			if (plan.missingUuids.length > 0 || alreadyApplied) {
				if (isAborted()) {
					return finishAborted()
				}

				downloadRan = true

				const gate = createCompletionGate()

				defer(gate.open)

				const selection =
					!initialStore &&
					!metaWasUnreadable &&
					!thoroughLocalView &&
					!listingDegraded &&
					!alreadyApplied &&
					plan.deferredMoves.length === 0 &&
					!movesFromReusedPath(plan.ops, remote)
						? this.selectMissingEntries({
								topLevelUuid,
								liveDirUri,
								remote,
								existingEntries,
								missingUuids: missingSet
							})
						: null

				if (selection) {
					checked = selection.checked

					const directoriesResult = await run(async () => {
						for (const { path } of selection.directories) {
							ensureDirectory(new FileSystem.Directory(liveDirUri, path))
						}
					})

					if (!directoriesResult.success) {
						pushError(treeError("store", errorMessage(directoriesResult.error)))

						return finish(errors)
					}

					if (isAborted()) {
						return finishAborted()
					}

					// Concurrency is the SDK's: it caps the files in flight.
					const downloads = await Promise.all(
						selection.files.map(async remoteEntry => ({
							remoteEntry,
							outcome: await run(async () => {
								const destination = new FileSystem.File(liveDirUri, remoteEntry.path)

								ensureDirectory(new FileSystem.Directory(FileSystem.Paths.dirname(destination.uri)))

								const delivered = await transfers.download({
									...downloadParams,
									item: remoteEntry.item,
									destination,
									awaitExternalCompletionBeforeMarkingAsFinished: gate.wait,
									bypassCache: true
								})

								if (delivered) {
									this.rememberUncommittedDownload(topLevelUuid, remoteEntry)
								}

								return delivered
							})
						}))
					)

					if (isAborted()) {
						return finishAborted()
					}

					let aborted = false

					for (const { remoteEntry, outcome } of downloads) {
						if (!outcome.success) {
							const sdkError = unwrapSdkError(outcome.error)

							// The thrown wrapper's own message is a debug dump.
							pushDownloadError(remoteEntry, sdkError?.kind(), sdkError?.message() ?? errorMessage(outcome.error))
						} else if (!outcome.data) {
							aborted = true
						}
					}

					if (aborted) {
						return finishAborted()
					}
				}

				const downloadResult = selection
					? null
					: await run(async () =>
							transfers.download({
								...downloadParams,
								item: directory,
								destination: liveDir,
								awaitExternalCompletionBeforeMarkingAsFinished: gate.wait,
								preserveDestinationOnStart: true
							})
						)

				if (downloadResult && !downloadResult.success) {
					if (isAborted()) {
						return finishAborted()
					}

					if (isConnectionFailureKind(unwrapSdkError(downloadResult.error)?.kind())) {
						markIncomplete()
					}

					pushError(treeError("download", errorMessage(downloadResult.error)))

					return finish(errors)
				}

				const transferred = downloadResult?.data

				if (downloadResult && !transferred) {
					// Aborted — nothing committed; the next pass picks this tree up again.
					return finishAborted()
				}

				// SDK-side tree-scan errors: the downloader's own remote scan failed somewhere, so
				// part of the tree was silently absent from its download set while the call still
				// resolved Ok. The dropped entries surface as fatal verify-missing errors below —
				// this degraded marker only records WHY, so the user sees the cause instead of a
				// bare "missing on disk".
				if (transferred && "scanErrors" in transferred && transferred.scanErrors.length > 0) {
					if (transferred.scanErrors.some(error => isConnectionFailureKind(callbackErrorKind(error)))) {
						markIncomplete()
					}

					pushError(
						treeError(
							"listing",
							`Download tree scan reported ${transferred.scanErrors.length} error(s) — entries it dropped are reported missing below`,
							true
						)
					)
				}

				if (transferred && !("scanErrors" in transferred && transferred.scanErrors.length > 0)) {
					for (const uuid of plan.missingUuids) {
						confirmedUuids.add(uuid)
					}
				}

				if (transferred && "errors" in transferred && transferred.errors.length > 0) {
					// First insertion wins, matching a first-seen tie-break between identical paths.
					const remoteByPath = new Map<string, RemoteTreeEntry & { item: DriveItem }>()

					for (const remoteEntry of remote.values()) {
						if (!remoteByPath.has(remoteEntry.path)) {
							remoteByPath.set(remoteEntry.path, remoteEntry)
						}
					}

					for (const downloadError of transferred.errors) {
						// Resolve the failed entry by matching the error's absolute local path against the
						// raw remote listing paths (longest suffix wins); fall back to the tree root. Remote
						// paths all start with "/", so the leftmost "/"-anchored suffix that is a key is
						// the longest match.
						let matched: (RemoteTreeEntry & { item: DriveItem }) | null = null

						for (let i = downloadError.path.indexOf("/"); i !== -1; i = downloadError.path.indexOf("/", i + 1)) {
							const hit = remoteByPath.get(downloadError.path.slice(i))

							if (hit) {
								matched = hit

								break
							}
						}

						if (matched) {
							confirmedUuids.delete(matched.uuid)
						} else {
							confirmedUuids.clear()
						}

						const downloadMessage = await run(async () => downloadError.error.message())

						pushDownloadError(
							matched,
							callbackErrorKind(downloadError.error),
							downloadMessage.success ? downloadMessage.data : "Download failed"
						)
					}
				}
			}

			// Verify-after-download — every remote entry must be PRESENT on disk before anything
			// advances. Runs after EVERY download regardless of pass mode (it is what makes a
			// committed meta trustworthy at write time) and on disk-verified passes even without
			// one. An index-only pass that downloaded nothing changed no bytes — it skips these
			// stats entirely (external damage is detected on thorough passes or at file-access
			// time, an accepted trade-off).
			//
			// Absence is FATAL (blocks the commit), except for a file whose content does not match its
			// declared hash: the SDK refuses to deliver that uuid, so it commits marked `damaged`. A copy
			// from before the SDK checked hashes, which the meta already claims, commits as it is. Any other
			// file at that path (an earlier version, leftovers, a truncated copy) is not this uuid's content.
			//
			// A size that diverges from the item's meta size is NOT fatal — meta sizes are
			// client-supplied and remote content can genuinely be shorter than claimed (crashed uploads,
			// for files that declare no hash); the SDK downloads every chunk that exists and reports
			// success. Treating the divergence as fatal would block the whole tree forever (the SDK can
			// never produce different bytes for the same uuid). Instead the delivered size is recorded on
			// the committed entry (so heals stop re-downloading it) and a DEGRADED warning surfaces the
			// likely-corrupt remote once per fresh observation.
			const verifiedFileUuids = new Set<string>()
			const observedSizeMismatches = new Map<string, number>()
			const entriesVerified = downloadRan || thoroughLocalView
			const damagedAbsentUuids = new Set<string>()
			const damagedStrayFiles: FileSystem.File[] = []

			if (entriesVerified) {
				for (const [uuid, remoteEntry] of remote) {
					const checkedSize = checked.get(uuid)

					if (checkedSize !== undefined) {
						if (checkedSize === null) {
							damagedAbsentUuids.add(uuid)
						} else if (!remoteEntry.isDirectory) {
							verifiedFileUuids.add(uuid)

							if (checkedSize !== expectedFileSize(remoteEntry.item)) {
								observedSizeMismatches.set(uuid, checkedSize)
							}
						}

						continue
					}

					// Deferred movers (and entries riding inside them) knowingly sit at their CURRENT
					// paths, not their remote ones — stat where the bytes actually are.
					const expectedPath = expectedDiskPath(uuid, remoteEntry.path)

					if (remoteEntry.isDirectory) {
						if (!new FileSystem.Directory(liveDirUri, expectedPath).exists) {
							pushError(
								makeSyncError({
									itemUuid: uuid,
									topLevelUuid,
									name: remoteEntry.item.data.decryptedMeta?.name ?? uuid,
									itemType: remoteEntry.item.type,
									kind: "verify",
									message: `Missing on disk after sync: ${expectedPath}`
								})
							)
						}

						continue
					}

					// One info() call per file — exists + size in a single native hop instead of two.
					const dataFile = new FileSystem.File(liveDirUri, expectedPath)
					const dataFileInfo = dataFile.info()

					if (!dataFileInfo.exists) {
						if (damagedUuids.has(uuid) || existingEntries[uuid]?.damaged) {
							damagedAbsentUuids.add(uuid)

							continue
						}

						pushError(
							makeSyncError({
								itemUuid: uuid,
								topLevelUuid,
								name: remoteEntry.item.data.decryptedMeta?.name ?? uuid,
								itemType: remoteEntry.item.type,
								kind: "verify",
								message: `Missing on disk after sync: ${expectedPath}`
							})
						)

						continue
					}

					const observedSize = dataFileInfo.size ?? 0
					const expectedSize = expectedFileSize(remoteEntry.item)

					if (damagedUuids.has(uuid)) {
						const existing = existingEntries[uuid]

						if (!existing || existing.damaged || missingSet.has(uuid) || observedSize !== (existing.diskSize ?? expectedSize)) {
							damagedAbsentUuids.add(uuid)
							damagedStrayFiles.push(dataFile)

							continue
						}
					}

					verifiedFileUuids.add(uuid)

					if (observedSize !== expectedSize) {
						observedSizeMismatches.set(uuid, observedSize)

						// Warn only when this divergence is a fresh observation — an entry already
						// committed at this exact delivered size has warned before, and re-nagging on
						// every manual sync of an otherwise-clean tree helps nobody.
						if (existingEntries[uuid]?.diskSize !== observedSize) {
							pushError(
								makeSyncError({
									itemUuid: uuid,
									topLevelUuid,
									name: remoteEntry.item.data.decryptedMeta?.name ?? uuid,
									itemType: remoteEntry.item.type,
									kind: "verify",
									degraded: true,
									message: `Stored with a size mismatch: ${expectedPath} holds ${observedSize} bytes but its metadata claims ${expectedSize} — the remote file content is likely incomplete`
								})
							)
						}
					}
				}
			}

			// Commit — advances ONLY when the pass verified clean apart from DEGRADED markers.
			// Download errors and missing-on-disk verify errors are not degraded, so they block here; the
			// one exception is a content hash mismatch, which no retry can fix. A verify SIZE-MISMATCH is
			// degraded (committed-but-suspect — see the verify-after-download rationale above) and
			// intentionally does NOT block.
			if (errors.some(error => error.degraded !== true)) {
				// A first store without a prior meta deletes its tree in finish(): nothing to remember.
				if (!initialStore || existingMeta !== null) {
					for (const uuid of confirmedUuids) {
						const remoteEntry = remote.get(uuid)

						if (remoteEntry && verifiedFileUuids.has(uuid) && !observedSizeMismatches.has(uuid)) {
							this.rememberUncommittedDownload(topLevelUuid, remoteEntry)
						}
					}
				}

				return finish(errors)
			}

			// Only now: a pass that cannot commit deletes nothing the current meta may still claim.
			for (const strayFile of damagedStrayFiles) {
				if (strayFile.exists) {
					strayFile.delete()
				}
			}

			// THOROUGH FIXED POINT — disk-verified no-op (a manual sync over a healthy committed
			// tree): the verify stats above ran and confirmed every entry in place at its expected
			// size. When nothing changed versus the existing meta (incl. per-entry delivered-size
			// records), skip the committedEntries build, the full meta serialize and the meta-text
			// read — the slow path below would only conclude metaUnchanged anyway. Mirrors the
			// index-only fast fixed point before the ops phase.
			if (
				thoroughLocalView &&
				!downloadRan &&
				!initialStore &&
				!metaWasUnreadable &&
				!listingDegraded &&
				errors.length === 0 &&
				plan.ops.length === 0 &&
				plan.missingUuids.length === 0 &&
				plan.deferredMoves.length === 0 &&
				remote.size === local.length
			) {
				let fixedPoint = true

				for (const [uuid, remoteEntry] of remote) {
					const existing = existingEntries[uuid]
					const committedDiskSize = verifiedFileUuids.has(uuid) ? observedSizeMismatches.get(uuid) : existing?.diskSize

					if (
						!existing ||
						existing.path !== remoteEntry.path ||
						committedDiskSize !== existing.diskSize ||
						damagedAbsentUuids.has(uuid) !== (existing.damaged === true) ||
						!serializeEquals(existing.item, remoteEntry.item)
					) {
						fixedPoint = false

						break
					}
				}

				if (fixedPoint) {
					return errors
				}
			}

			// Committed entries: every remote entry — deferred movers (and their riders) at their
			// CURRENT disk path rather than the remote one — plus, on a degraded pass only, the
			// VERIFIED UNION's preserved entries: existing-meta entries absent from the degraded
			// listing (exactly the uuids the skipped delete phase kept on disk). They were verified
			// by the pass that originally committed them; each is included with its existing item
			// only when its bytes are still present right now.
			const committedEntries = new Map<
				string,
				{
					item: DriveItem
					path: string
					diskSize?: number
					damaged?: true
				}
			>()

			for (const [uuid, remoteEntry] of remote) {
				// Delivered-size record: a freshly verified mismatch records its observed size; an
				// entry this pass did NOT stat (index-only commit) carries its existing record; a
				// verified entry whose size matches its meta drops any stale record.
				const diskSize = verifiedFileUuids.has(uuid) ? observedSizeMismatches.get(uuid) : existingEntries[uuid]?.diskSize
				// The same for the damaged marker: gone once the verify found the file on disk.
				const damaged = entriesVerified ? damagedAbsentUuids.has(uuid) : existingEntries[uuid]?.damaged === true

				committedEntries.set(uuid, {
					item: remoteEntry.item,
					path: expectedDiskPath(uuid, remoteEntry.path),
					...(diskSize !== undefined && !damaged
						? {
								diskSize
							}
						: {}),
					...(damaged
						? {
								damaged
							}
						: {})
				})
			}

			if (listingDegraded) {
				const committedPaths = new Set<string>()

				for (const committedEntry of committedEntries.values()) {
					committedPaths.add(committedEntry.path)
				}

				const localStatByUuid = new Map<string, boolean>()

				for (const localEntry of local) {
					localStatByUuid.set(localEntry.uuid, localEntry.existsOnDisk)
				}

				for (const uuid in existingEntries) {
					const entry = existingEntries[uuid]

					if (!entry || remote.has(uuid)) {
						continue
					}

					// Drop preserved entries whose pre-pass stat said missing — an unlisted entry
					// whose bytes are gone has nothing verified to preserve (it re-enters via the
					// listing + download once the listing reads clean again). Index-only passes
					// trust the meta here (the view is all-true); the re-stat below still guards
					// every path the union actually commits.
					if (localStatByUuid.get(uuid) !== true) {
						continue
					}

					// The move phase may have carried an unlisted entry along inside a moved/renamed
					// ancestor directory — the planner's finalPaths already tracked the entry through
					// every executed move, so the union records its CURRENT on-disk path.
					const path = plan.finalPaths.get(uuid) ?? entry.path

					// A committed entry already claims this exact path (e.g. the file was re-created
					// under a new uuid): the downloaded bytes own it — aliasing the stale uuid onto
					// the same path would lie about what is on disk. Drop the preserved entry;
					// cleanup happens once the listing is clean.
					if (committedPaths.has(path)) {
						continue
					}

					// Verified union: re-stat the final path so the committed meta only ever claims
					// bytes that are actually present. Size compares against the recorded delivered
					// size when present (same drift rule as the local view above).
					if (isDirectoryItem(entry.item)) {
						if (!new FileSystem.Directory(liveDirUri, path).exists) {
							continue
						}
					} else if (!entry.damaged) {
						const preservedInfo = new FileSystem.File(liveDirUri, path).info()
						const expectedSize = entry.diskSize ?? expectedFileSize(entry.item)

						if (!preservedInfo.exists || (preservedInfo.size ?? 0) !== expectedSize) {
							continue
						}
					}

					committedEntries.set(uuid, {
						item: entry.item,
						path,
						...(entry.diskSize !== undefined
							? {
									diskSize: entry.diskSize
								}
							: {}),
						...(entry.damaged
							? {
									damaged: entry.damaged
								}
							: {})
					})
				}
			}

			// Current on-disk meta text, read LAZILY — only passes that reach the commit step pay
			// the (potentially multi-megabyte) read; fast fixed-point passes above never do.
			const currentMetaInfo = metaFile.info()
			const currentMetaText = currentMetaInfo.exists && (currentMetaInfo.size ?? 0) > 0 ? await metaFile.text() : null

			// Canonical entry order: plain lexicographic uuid sort (identical to the previous
			// tuple-sort comparator), built without the intermediate entries array.
			const sortedEntryUuids = [...committedEntries.keys()].sort()
			const committedRecord: DirectoryOfflineMeta["entries"] = {}

			for (let i = 0; i < sortedEntryUuids.length; i++) {
				const uuid = sortedEntryUuids[i] as string
				const committedEntry = committedEntries.get(uuid)

				if (committedEntry) {
					committedRecord[uuid] = committedEntry
				}
			}

			const serialized = serialize({
				item: directory,
				parent,
				entries: committedRecord
			} satisfies DirectoryOfflineMeta)

			const metaUnchanged = currentMetaText !== null && serialized === currentMetaText

			if (metaUnchanged && !downloadRan && !metaWasUnreadable) {
				// Fixed point: nothing changed — a TRUE no-op pass performs zero writes and no sweep.
				// Degraded markers (if any) still surface to the caller every pass.
				return errors
			}

			if (metaUnchanged) {
				// Byte-identical meta after a heal pass: skip the meta write, overlap dedup and index
				// update (all derived from the unchanged meta) — but a download still changed bytes on
				// disk, so derived caches are dropped and the orphan sweep below still runs (crashed
				// .filendl partials must not outlive a heal).
				if (downloadRan) {
					this.invalidateCaches()
				}
			} else {
				atomicWrite(metaFile, serialized)

				this.invalidateTreeMeta(topLevelUuid)

				// Overlap dedup: entries of this tree (incl. degraded-pass preserved ones) subsume
				// their standalone copies. The flattened index contains EVERY nested entry of this
				// tree, so gating on the index alone would degenerate into one existence stat per
				// committed entry — instead list each storage root once and gate on actual on-disk
				// top-level uuids (typically a handful).
				const currentIndex = await this.readIndex()
				const standaloneFileUuids = new Set<string>()

				for (const entry of FILES_DIRECTORY.list()) {
					standaloneFileUuids.add(entry.name)
				}

				const storedTreeUuids = new Set<string>()

				for (const entry of DIRECTORIES_DIRECTORY.list()) {
					storedTreeUuids.add(entry.name)
				}

				for (const [entryUuid, { damaged }] of committedEntries) {
					// This tree does not hold a damaged file's bytes, so a standalone copy is the only one.
					if (!damaged && standaloneFileUuids.has(entryUuid) && currentIndex.files[entryUuid]) {
						const standaloneFileDir = new FileSystem.Directory(`${FILES_DIRECTORY_URI}/${entryUuid}`)

						if (standaloneFileDir.exists) {
							standaloneFileDir.delete()
						}

						this.invalidateStandaloneMeta(entryUuid)
					}

					// Don't delete ourselves — we're reconciling this tree, not a nested one.
					if (storedTreeUuids.has(entryUuid) && entryUuid !== topLevelUuid && currentIndex.directories[entryUuid]) {
						this.deleteTree(entryUuid)
					}
				}

				this.invalidateCaches()

				if (!skipIndexUpdate) {
					await this.commitIndex()
				}
			}

			// The meta claims every downloaded file now.
			this.uncommittedDownloads.delete(topLevelUuid)

			// Orphan sweep — only after a verified, NON-DEGRADED pass that ran a download or started
			// with an unreadable meta: delete physical paths the COMMITTED meta does not claim (this
			// also cleans crashed .filendl partials). Never runs on true no-op passes.
			//
			// Gated on !listingDegraded. The sweep deletes on absence from committedEntries, but
			// a degraded listing's absences are untrustworthy (the same reason the delete phase is
			// skipped — allowDeletes:false). The verified-union normally re-commits the existing-meta
			// entries a degraded listing omitted — EXCEPT when the tree meta is unreadable, where
			// existingEntries is empty and the union preserves nothing, so a degraded heal pass would
			// wipe the bytes of any unlisted subtree. Defer the (non-urgent) cleanup to the next clean
			// pass; the verified-union still protects the readable-meta degraded case meanwhile.
			//
			// Membership is compared in NFC: iOS Foundation reports directory listings with
			// DECOMPOSED (NFD) Unicode names while listing/meta paths carry whatever form was
			// uploaded (usually NFC) — raw-string comparison made the sweep treat every file under
			// an umlaut-named directory as an orphan and delete the verified, just-committed
			// subtree. Disk operations still use the raw entry handles; only the comparison keys
			// are normalized.
			if ((downloadRan || metaWasUnreadable) && !listingDegraded) {
				const claimed = new Set<string>()

				for (const committedEntry of committedEntries.values()) {
					// ONE normalize per full path: NFC composition never crosses or affects "/"
					// (solidus participates in no canonical compositions), so slash-aligned slices
					// of the normalized path equal the normalized slices the old per-ancestor
					// normalize produced. The walk also stops at the first already-claimed
					// ancestor — shared parents are claimed exactly once instead of once per
					// descendant.
					let current = normalizeNfcFast(committedEntry.path)

					while (current !== "" && current !== "/" && !claimed.has(current)) {
						claimed.add(current)

						const lastSlash = current.lastIndexOf("/")

						current = lastSlash <= 0 ? "/" : current.slice(0, lastSlash)
					}
				}

				const metaName = metaFileName(topLevelUuid)

				const sweep = (dir: FileSystem.Directory, relPrefix: string): void => {
					for (const entry of dir.list()) {
						if (relPrefix === "" && entry.name === metaName) {
							continue
						}

						const relPath = `${relPrefix}/${entry.name}`

						if (claimed.has(normalizeNfcFast(relPath))) {
							if (entry instanceof FileSystem.Directory) {
								sweep(entry, relPath)
							}

							continue
						}

						if (entry.exists) {
							entry.delete()
						}
					}
				}

				sweep(liveDir, "")
			}

			// Committed. Degraded markers (if any) still bubble so the caller's error surface keeps
			// reporting the listing degradation until it clears.
			return errors
		})

		if (!result.success) {
			// Whatever broke after the abort (a logout tears the SDK client down) is part of it.
			if (isAborted()) {
				markIncomplete()

				return []
			}

			throw result.error
		}

		return result.data
	}

	// Which single files and directories bring a trusted tree up to the remote view, or null when that takes the
	// directory download: too many files are missing, or one may already be on disk. Every entry is checked on
	// disk: the pass trusted the meta so far, and the bytes a directory download would have restored must not
	// end up committed as they are. `checked` holds the entries found in place, with their size on disk, or null
	// for a damaged file that is not there.
	private selectMissingEntries({
		topLevelUuid,
		liveDirUri,
		remote,
		existingEntries,
		missingUuids
	}: {
		topLevelUuid: string
		liveDirUri: string
		remote: ReadonlyMap<string, RemoteTreeEntry & { item: DriveItem }>
		existingEntries: DirectoryOfflineMeta["entries"]
		missingUuids: ReadonlySet<string>
	}): {
		directories: RemoteTreeEntry[]
		files: (RemoteTreeEntry & { item: DriveItem })[]
		checked: Map<string, number | null>
	} | null {
		let missingFileCount = 0

		for (const uuid of missingUuids) {
			if (remote.get(uuid)?.isDirectory === false && ++missingFileCount > SELECTIVE_DOWNLOAD_MAX_FILES) {
				return null
			}
		}

		const uncommitted = this.uncommittedDownloads.get(topLevelUuid)
		const directories: RemoteTreeEntry[] = []
		const files: (RemoteTreeEntry & { item: DriveItem })[] = []
		const checked = new Map<string, number | null>()
		// The SDK skips a name that is not a single path component, and everything below it. Such entries are not
		// downloaded here either and surface as missing, like after a directory download.
		const unsafePrefixes: string[] = []

		for (const { item, path, isDirectory } of remote.values()) {
			if (isDirectory && !isSingleComponentName(item)) {
				unsafePrefixes.push(`${path}/`)
			}
		}

		for (const remoteEntry of remote.values()) {
			const { uuid, item, path, isDirectory } = remoteEntry

			if (!isSingleComponentName(item) || unsafePrefixes.some(prefix => path.startsWith(prefix))) {
				continue
			}

			if (isDirectory) {
				if (new FileSystem.Directory(liveDirUri, path).exists) {
					checked.set(uuid, 0)
				} else {
					directories.push(remoteEntry)
				}

				continue
			}

			const existing = existingEntries[uuid]
			const info = new FileSystem.File(liveDirUri, path).info()

			if (info.exists && (info.size ?? 0) === (existing?.diskSize ?? expectedFileSize(item))) {
				// An unclaimed file that this process did not deliver. It may be what an earlier process downloaded
				// and could not commit: only the directory download compares it with the remote hash and keeps it.
				if (!existing && uncommitted?.get(path) !== uuid) {
					return null
				}

				checked.set(uuid, info.size ?? 0)

				continue
			}

			if (!info.exists && existing?.damaged) {
				checked.set(uuid, null)

				continue
			}

			files.push(remoteEntry)

			if (files.length > SELECTIVE_DOWNLOAD_MAX_FILES) {
				return null
			}
		}

		return {
			directories,
			files,
			checked
		}
	}

	private rememberUncommittedDownload(topLevelUuid: string, { uuid, path }: RemoteTreeEntry): void {
		const downloads = this.uncommittedDownloads.get(topLevelUuid)

		if (downloads) {
			downloads.set(path, uuid)
		} else {
			this.uncommittedDownloads.set(topLevelUuid, new Map([[path, uuid]]))
		}
	}

	// Resolves true when the file IS stored offline on return (download completed + meta written,
	// or it was already stored / nested inside a stored tree), false when the download was ABORTED
	// (transfers.download returned null, or the signal or cancel() fired while it queued) — nothing was
	// committed and the partial dir is cleaned up.
	// Failures still throw. Callers that must not treat an aborted store as durable (e.g. the sync
	// version adoption, which only drops the old copy once the new one is stored) check the boolean.
	public async storeFile({
		file,
		parent,
		skipIndexUpdate,
		background,
		signal
	}: {
		file: DriveItem
		parent: OfflineParent
		skipIndexUpdate?: boolean
		background?: boolean
		signal?: AbortSignal
	}): Promise<boolean> {
		const { isAborted, combinedSignal } = this.captureAbort(signal)

		const result = await run(async defer => {
			if (!isFileItem(file)) {
				throw new Error("Item not of type file")
			}

			if (!file.data.decryptedMeta) {
				throw new Error("File missing decrypted meta")
			}

			// The per-uuid lock serializes the whole guard→delete→download→index section against another
			// store call for the same file, so neither wipes the other's in-flight target.
			await this.enterStoreSection(defer, file.data.uuid, { storeMutex: true })

			if (isAborted()) {
				return false
			}

			if (await this.isItemStored(file)) {
				return true
			}

			// Skip if this file already exists inside a stored directory tree (overlap guard).
			const uuidToTopLevel = await this.buildUuidToTopLevelIndex()

			if (uuidToTopLevel.has(file.data.uuid)) {
				return true
			}

			// Nothing awaits between here and the download call.
			if (isAborted()) {
				return false
			}

			const standaloneDir = new FileSystem.Directory(FileSystem.Paths.join(FILES_DIRECTORY.uri, file.data.uuid))
			const dataFile = new FileSystem.File(FileSystem.Paths.join(standaloneDir.uri, diskName(file.data.decryptedMeta.name)))
			const metaFile = new FileSystem.File(FileSystem.Paths.join(standaloneDir.uri, metaFileName(file.data.uuid)))

			if (standaloneDir.exists) {
				standaloneDir.delete()
			}

			this.invalidateStandaloneMeta(file.data.uuid)

			standaloneDir.create({
				intermediates: true,
				idempotent: true
			})

			const innerResult = await run(async defer => {
				const gate = createCompletionGate()

				defer(gate.open)

				const downloadResult = await transfers.download({
					item: file,
					destination: dataFile,
					background: background ?? false,
					// Only a sync pass batches its index update, and it repeats its stores by itself.
					automatic: skipIndexUpdate ? true : undefined,
					awaitExternalCompletionBeforeMarkingAsFinished: gate.wait,
					signal: combinedSignal(defer)
				})

				// Aborted (null result): nothing was committed — no meta write, no index update.
				if (!downloadResult) {
					return false
				}

				writeStandaloneMeta(metaFile, {
					item: file,
					parent,
					diskSize: deliveredDiskSize(file, dataFile)
				})

				this.invalidateStandaloneMeta(file.data.uuid)
				this.invalidateStandaloneCaches()

				await this.commitIndex(
					(files, uuidToTopLevel) => {
						// A stored tree's entry wins, as in a rebuild.
						if (!uuidToTopLevel.has(file.data.uuid)) {
							files[file.data.uuid] = {
								item: file,
								parent
							}
						}
					},
					skipIndexUpdate
				)

				return true
			})

			if (!innerResult.success) {
				if (standaloneDir.exists) {
					standaloneDir.delete()
				}

				this.invalidateStandaloneMeta(file.data.uuid)

				throw innerResult.error
			}

			if (!innerResult.data) {
				// Aborted: clean up the partial download dir (same as the failure path) so no
				// meta-less files/{uuid}/ residue is left behind, and report not-stored.
				if (standaloneDir.exists) {
					standaloneDir.delete()
				}

				this.invalidateStandaloneMeta(file.data.uuid)

				return false
			}

			return true
		})

		if (!result.success) {
			// Whatever broke after the abort (a logout tears the SDK client down) is part of it.
			if (isAborted()) {
				return false
			}

			logger.error("offline", "storeFile failed", { uuid: file.data.uuid, error: result.error })

			throw result.error
		}

		return result.data
	}

	// Meta-preserving standalone self-heal: re-downloads a stored standalone file's bytes to the
	// exact files/{uuid}/{name} data path while KEEPING the existing meta. Stale data files left
	// behind by an older name are removed first; the meta is only rewritten after a successful
	// download. A failed or aborted heal leaves the meta untouched — the item stays listed offline
	// so the next sync pass retries. No index update — callers batch one at the end of their pass.
	// Resolves true when the download completed and the meta was rewritten, false when the download
	// was aborted, or when there is nothing left to heal once the lock is held: the entry was removed
	// meanwhile, or with onlyIfBroken its meta became readable. Failures still throw.
	public async redownloadStandaloneFile({
		item,
		parent,
		onlyIfBroken,
		signal
	}: {
		item: DriveItem
		parent: OfflineParent
		onlyIfBroken?: boolean
		signal?: AbortSignal
	}): Promise<boolean> {
		const { isAborted, combinedSignal } = this.captureAbort(signal)

		const result = await run(async defer => {
			if (!isFileItem(item)) {
				throw new Error("Item not of type file")
			}

			if (!item.data.decryptedMeta) {
				throw new Error("File missing decrypted meta")
			}

			await this.enterStoreSection(defer, item.data.uuid, { storeMutex: true })

			const standaloneDir = new FileSystem.Directory(FileSystem.Paths.join(FILES_DIRECTORY.uri, item.data.uuid))

			if (!standaloneDir.exists) {
				return false
			}

			if (onlyIfBroken && (await this.readStandaloneMeta(item.data.uuid)) !== null) {
				return false
			}

			// Nothing awaits between here and the download call.
			if (isAborted()) {
				return false
			}

			const metaName = metaFileName(item.data.uuid)
			const dataFileName = diskName(item.data.decryptedMeta.name)
			let deletedStaleData = false

			// Drop stale data files from an older name (the heal may follow a remote rename) — never
			// the meta, never the current data file (the download overwrites it in place). Names
			// compare in NFC: iOS Foundation lists names in NFD, and a raw compare would classify
			// the CURRENT umlaut-named data file as stale, deleting it on every heal.
			const metaNameNfc = normalizeNfcFast(metaName)
			const dataFileNameNfc = normalizeNfcFast(dataFileName)

			for (const entry of standaloneDir.list()) {
				const entryNameNfc = normalizeNfcFast(entry.name)

				if (entryNameNfc === metaNameNfc || entryNameNfc === dataFileNameNfc) {
					continue
				}

				if (entry.exists) {
					entry.delete()

					deletedStaleData = true
				}
			}

			if (deletedStaleData) {
				// The physical data changed underneath the derived caches (getLocalFile may have
				// cached the old-name file) — drop them even if the download below fails.
				this.invalidateStandaloneMeta(item.data.uuid)
				this.invalidateStandaloneCaches()
			}

			const dataFile = new FileSystem.File(FileSystem.Paths.join(standaloneDir.uri, dataFileName))

			const downloaded = await transfers.download({
				item,
				destination: dataFile,
				background: false,
				automatic: true,
				// Re-download fresh bytes. Without this the download's cache shortcut resolves the
				// source to this exact dataFile (offline.getLocalFile returns it), then deletes it and
				// copies the now-deleted file onto itself — destroying the bytes the heal is replacing.
				bypassCache: true,
				signal: combinedSignal(defer)
			})

			if (!downloaded) {
				// Aborted — meta untouched; the next sync pass retries the heal.
				return false
			}

			const metaFile = new FileSystem.File(FileSystem.Paths.join(standaloneDir.uri, metaName))

			writeStandaloneMeta(metaFile, {
				item,
				parent,
				diskSize: deliveredDiskSize(item, dataFile)
			})

			this.invalidateStandaloneMeta(item.data.uuid)
			this.invalidateStandaloneCaches()

			return true
		})

		if (!result.success) {
			if (isAborted()) {
				return false
			}

			throw result.error
		}

		return result.data
	}

	public async storeDirectory({
		directory,
		parent,
		skipIndexUpdate,
		background,
		signal
	}: {
		directory: DriveItem
		parent: OfflineParent
		skipIndexUpdate?: boolean
		background?: boolean
		signal?: AbortSignal
	}): Promise<OfflineSyncError[]> {
		const { isAborted } = this.captureAbort(signal)

		if (await this.isItemStored(directory)) {
			return []
		}

		// Skip if this dir is already nested inside another stored directory (but not if it IS a top-level entry).
		const uuidToTopLevel = await this.buildUuidToTopLevelIndex()
		const topLevelUuid = uuidToTopLevel.get(directory.data.uuid)

		if (topLevelUuid && topLevelUuid !== directory.data.uuid) {
			return []
		}

		// reconcileTree captures the abort state itself, but only from here on.
		if (isAborted()) {
			return []
		}

		const errors = await this.reconcileTree({
			directory,
			parent,
			skipIndexUpdate,
			background,
			initialStore: true,
			signal
		})

		// reconcileTree returns non-degraded errors for an initial store only when a readable
		// committed meta already existed at pass start (it deletes the partial tree and throws
		// otherwise). Surface such failures to the caller WITHOUT deleting the committed tree.
		// Degraded-only error sets mean the pass COMMITTED (verified union) — the store succeeded;
		// they are RETURNED so the caller can surface them (sync passes re-surface their own).
		const fatal = errors.filter(error => error.degraded !== true)

		if (fatal.length > 0) {
			throw new Error(fatal[0]?.message ?? "Storing directory offline failed")
		}

		return errors
	}

	private treeView(topLevelUuid: string, meta: DirectoryOfflineMeta): TreeView {
		const cached = this.treeViews.get(meta)

		if (cached) {
			return cached
		}

		const entryUuids = Object.keys(meta.entries)
		const uuidToPath: Record<string, string> = {
			[topLevelUuid]: "/"
		}
		const pathToItem: Record<string, DriveItem> = {
			"/": meta.item
		}

		for (let i = 0; i < entryUuids.length; i++) {
			const entryMeta = meta.entries[entryUuids[i] as string]

			if (!entryMeta || !isDirectoryItem(entryMeta.item)) {
				continue
			}

			pathToItem[entryMeta.path] = entryMeta.item
			uuidToPath[entryMeta.item.data.uuid] = entryMeta.path
		}

		const view: TreeView = {
			uuidToPath,
			pathToItem,
			childrenByDir: null,
			subtreeStats: null
		}

		this.treeViews.set(meta, view)

		return view
	}

	private treeChildrenByDir(meta: DirectoryOfflineMeta, view: TreeView): Map<string, TreeEntry[]> {
		if (view.childrenByDir) {
			return view.childrenByDir
		}

		const entryUuids = Object.keys(meta.entries)
		const childrenByDir = new Map<string, TreeEntry[]>()

		for (let i = 0; i < entryUuids.length; i++) {
			const entryMeta = meta.entries[entryUuids[i] as string]

			if (!entryMeta || entryMeta.damaged) {
				continue
			}

			const dirname = rawPathDirname(entryMeta.path)
			const bucket = childrenByDir.get(dirname)

			if (bucket) {
				bucket.push(entryMeta)
			} else {
				childrenByDir.set(dirname, [entryMeta])
			}
		}

		view.childrenByDir = childrenByDir

		return childrenByDir
	}

	// An entry with dirname D counts toward target P exactly when D === P, or D starts with P + "/"
	// (with "/" itself matching any D that starts with "/"). Those targets are D, every prefix of D
	// ending before a "/", and "/" — each counted once per entry.
	private treeSubtreeStats(meta: DirectoryOfflineMeta, view: TreeView): Map<string, OfflineSizeStats> {
		if (view.subtreeStats) {
			return view.subtreeStats
		}

		const subtreeStats = new Map<string, OfflineSizeStats>()
		const add = (path: string, size: number, files: number, dirs: number): void => {
			const stats = subtreeStats.get(path)

			if (stats) {
				stats.size += size
				stats.files += files
				stats.dirs += dirs
			} else {
				subtreeStats.set(path, {
					size,
					files,
					dirs
				})
			}
		}

		for (const [dirname, children] of this.treeChildrenByDir(meta, view)) {
			let size = 0
			let files = 0
			let dirs = 0

			for (let i = 0; i < children.length; i++) {
				const child = children[i] as TreeEntry

				if (isDirectoryItem(child.item)) {
					dirs += 1
				} else {
					size += Number(child.item.data.decryptedMeta?.size ?? 0)
					files += 1
				}
			}

			add(dirname, size, files, dirs)

			const rooted = dirname.charCodeAt(0) === 47

			// From 1: a prefix of length 0 is "", which never resolves as a target. A length-1 prefix
			// of a rooted dirname is "/", added once below instead.
			for (let i = rooted ? 2 : 1; i < dirname.length; i++) {
				if (dirname.charCodeAt(i) === 47) {
					add(dirname.slice(0, i), size, files, dirs)
				}
			}

			if (rooted && dirname !== "/") {
				add("/", size, files, dirs)
			}
		}

		view.subtreeStats = subtreeStats

		return subtreeStats
	}

	// Converts a directory DriveItem at the given path into an AnyDirWithContext for SDK calls.
	// Needed because listDirectories returns DriveItems but SDK listing APIs require AnyDirWithContext.
	private findParentAnyDirWithContext(pathToItem: Record<string, DriveItem>, dirname: string): OfflineParent | null {
		const item = pathToItem[dirname]

		if (!item) {
			return null
		}

		const context = directoryDriveItemToAnyDirWithContext(item)

		if (context) {
			return context
		}

		// A nested shared entry carries no stamped role of its own (raw recursive listings expose
		// none) and the share-context cache is session-scoped — but a share role is uniform within a
		// stored subtree, so recover it from the tree root's stamped item instead of dropping the row.
		if (item.type !== "sharedDirectory") {
			return null
		}

		const root = pathToItem["/"]
		const rootRole =
			root && (root.type === "sharedDirectory" || root.type === "sharedRootDirectory") ? root.data.sharingRole : undefined

		if (!rootRole) {
			return null
		}

		return new AnyDirWithContext.Shared(
			AnySharedDirWithContext.new({
				dir: new AnySharedDir.Dir(item.data),
				shareInfo: rootRole
			})
		)
	}

	// Lists offline directories (and their files). Without parent: returns top-level stored directories.
	// With parent: navigates into a stored directory tree and returns only the immediate children of that parent.
	// The parent may also be a bare-uuid reference from the listing path (no SDK context; index-resolved).
	public async listDirectories(parent?: OfflineParent | OfflineUuidParent): Promise<{
		files: OfflineEntry[]
		directories: OfflineEntry[]
	}> {
		const cacheKey: string = parent ? parentCacheKey(parent) : "root"
		const cached = this.listDirectoriesCache.get(cacheKey)

		if (cached) {
			return cached
		}

		const epoch = this.mutationCounter

		this.ensureDirectories()

		const directories: OfflineEntry[] = []
		const files: OfflineEntry[] = []
		const topLevelEntries = DIRECTORIES_DIRECTORY.list()

		if (!parent) {
			await Promise.all(
				topLevelEntries.map(async topLevelEntry => {
					if (!(topLevelEntry instanceof FileSystem.Directory) || !validateUuid(topLevelEntry.name)) {
						return
					}

					const meta = await this.readDirectoryMeta(topLevelEntry.name)

					if (!meta) {
						return
					}

					if (!isDirectoryItem(meta.item)) {
						return
					}

					directories.push({
						item: meta.item,
						parent: meta.parent
					})
				})
			)

			const noParentResult = {
				files,
				directories
			}

			if (epoch === this.mutationCounter) {
				this.listDirectoriesCache.set(cacheKey, noParentResult)
			}

			return noParentResult
		}

		// Resolve the parent to a bare uuid. A string is the sharedInRoot sentinel (→ null); a
		// { kind: "uuid" } reference comes from the listing path (no SDK context, index-resolved);
		// otherwise unwrapAnyDirUuid reduces a full AnyDirWithContext (which sync paths still pass)
		// structurally by tag, so revived non-live instances resolve too.
		const parentUuid: string | null = typeof parent === "string" ? null : "kind" in parent ? parent.uuid : unwrapAnyDirUuid(parent)

		if (!parentUuid) {
			return {
				files,
				directories
			}
		}

		const uuidToTopLevel = await this.buildUuidToTopLevelIndex()
		const topLevelUuid = uuidToTopLevel.get(parentUuid) ?? null

		if (!topLevelUuid) {
			return {
				files,
				directories
			}
		}

		const directoryMeta = await this.readDirectoryMeta(topLevelUuid)

		if (!directoryMeta) {
			return {
				files,
				directories
			}
		}

		const view = this.treeView(topLevelUuid, directoryMeta)
		const targetPath = view.uuidToPath[parentUuid]

		if (!targetPath) {
			return {
				files,
				directories
			}
		}

		const children = this.treeChildrenByDir(directoryMeta, view).get(targetPath)
		// Every child shares this parent. Resolved per call, never stored in the view: the share
		// context it reads is session-mutable.
		const childParent = children ? this.findParentAnyDirWithContext(view.pathToItem, targetPath) : null

		if (children && childParent) {
			for (let i = 0; i < children.length; i++) {
				const entryMeta = children[i] as TreeEntry
				const target = isDirectoryItem(entryMeta.item) ? directories : files

				target.push({
					item: entryMeta.item,
					parent: childParent
				})
			}
		}

		const parentResult = {
			files,
			directories
		}

		if (epoch === this.mutationCounter) {
			this.listDirectoriesCache.set(cacheKey, parentResult)
		}

		return parentResult
	}

	// Distinguishes "stored but empty" from "not stored" for the listing path's not-found contract.
	// Backed by the same index listDirectories resolves against — which maps every top-level stored
	// directory as well as its nested entries — so membership answers "will listDirectories find it".
	public async hasIndexedDirectory(uuid: string): Promise<boolean> {
		const uuidToTopLevel = await this.buildUuidToTopLevelIndex()

		return uuidToTopLevel.has(uuid)
	}

	// Flattens all stored directory trees into a single list of files + directories.
	// Deduplicates by UUID because the same item could appear in overlapping trees.
	public async listDirectoriesRecursive(): Promise<Awaited<ReturnType<typeof this.listDirectories>>> {
		if (this.listDirectoriesRecursiveCache) {
			return this.listDirectoriesRecursiveCache
		}

		const epoch = this.mutationCounter

		this.ensureDirectories()

		const directories: OfflineEntry[] = []
		const files: OfflineEntry[] = []
		const seenUuids = new Set<string>()
		const topLevelEntries = DIRECTORIES_DIRECTORY.list()

		await Promise.all(
			topLevelEntries.map(async topLevelEntry => {
				if (!(topLevelEntry instanceof FileSystem.Directory) || !validateUuid(topLevelEntry.name)) {
					return
				}

				const directoryMeta = await this.readDirectoryMeta(topLevelEntry.name)

				if (!directoryMeta) {
					return
				}

				if (!isDirectoryItem(directoryMeta.item)) {
					return
				}

				if (seenUuids.has(directoryMeta.item.data.uuid)) {
					return
				}

				seenUuids.add(directoryMeta.item.data.uuid)

				directories.push({
					item: directoryMeta.item,
					parent: directoryMeta.parent
				})

				const entryUuids = Object.keys(directoryMeta.entries)
				const { pathToItem } = this.treeView(topLevelEntry.name, directoryMeta)
				// Siblings share a parent; the loop never awaits, so the share context stays put.
				const parentByDirname = new Map<string, OfflineParent | null>()

				for (let i = 0; i < entryUuids.length; i++) {
					const entryMeta = directoryMeta.entries[entryUuids[i] as string]

					if (!entryMeta || entryMeta.damaged) {
						continue
					}

					const dirname = rawPathDirname(entryMeta.path)

					if (seenUuids.has(entryMeta.item.data.uuid)) {
						continue
					}

					let parent = parentByDirname.get(dirname)

					if (parent === undefined) {
						parent = this.findParentAnyDirWithContext(pathToItem, dirname)

						parentByDirname.set(dirname, parent)
					}

					if (!parent) {
						continue
					}

					seenUuids.add(entryMeta.item.data.uuid)

					const target = isDirectoryItem(entryMeta.item) ? directories : files

					target.push({
						item: entryMeta.item,
						parent
					})
				}
			})
		)

		const recursiveResult = {
			files,
			directories
		}

		if (epoch === this.mutationCounter) {
			this.listDirectoriesRecursiveCache = recursiveResult
		}

		return recursiveResult
	}

	public async itemSize(item: DriveItem): Promise<OfflineSizeStats> {
		const cachedSize = this.itemSizeCache.get(item.data.uuid)

		if (cachedSize) {
			return cachedSize
		}

		const epoch = this.mutationCounter

		this.ensureDirectories()

		if (isFileItem(item)) {
			const index = await this.readIndex()
			const fileEntry = index.files[item.data.uuid]

			if (!fileEntry || !isFileItem(fileEntry.item)) {
				return {
					size: 0,
					files: 0,
					dirs: 0
				}
			}

			const sizeResult = {
				size: Number(fileEntry.item.data.decryptedMeta?.size ?? 0),
				files: 1,
				dirs: 0
			}

			if (epoch === this.mutationCounter) {
				this.itemSizeCache.set(item.data.uuid, sizeResult)
			}

			return sizeResult
		}

		const uuidToTopLevel = await this.buildUuidToTopLevelIndex()
		const topLevelUuid = uuidToTopLevel.get(item.data.uuid)

		if (!topLevelUuid) {
			return {
				size: 0,
				files: 0,
				dirs: 0
			}
		}

		const directoryMeta = await this.readDirectoryMeta(topLevelUuid)

		if (!directoryMeta) {
			return {
				size: 0,
				files: 0,
				dirs: 0
			}
		}

		const view = this.treeView(topLevelUuid, directoryMeta)
		const targetPath = view.uuidToPath[item.data.uuid]

		if (!targetPath) {
			return {
				size: 0,
				files: 0,
				dirs: 0
			}
		}

		const stats = this.treeSubtreeStats(directoryMeta, view).get(targetPath)
		// A copy: callers must never hold the view's accumulator.
		const sizeResult = {
			size: stats?.size ?? 0,
			files: stats?.files ?? 0,
			dirs: stats?.dirs ?? 0
		}

		if (epoch === this.mutationCounter) {
			this.itemSizeCache.set(item.data.uuid, sizeResult)
		}

		return sizeResult
	}

	// Cancels running and queued downloads first: the exclusive section waits for every store section to leave.
	public async clearAll(): Promise<void> {
		this.cancel()

		await this.clearBarrier.runExclusive(async () => {
			this.dropIndexFlush()

			if (DIRECTORY.exists) {
				DIRECTORY.delete()
			}

			this.directoriesEnsured = false
			this.setIndexCache(null)

			this.ensureDirectories()
			this.invalidateAllMetas()
			this.invalidateCaches()
		})

		// Rebuild the index after leaving the exclusive section. updateIndex() re-takes the
		// clearBarrier, which is free here (runExclusive has already returned, so there is no
		// nesting) — and the rebuild reflects the just-wiped (empty) store.
		await this.updateIndex()
	}

	public async size(): Promise<OfflineSizeStats> {
		const index = await this.readIndex()
		const files = Object.keys(index.files).length
		const dirs = Object.keys(index.directories).length

		const size = sumLocalDirectoryFileBytes(FILES_DIRECTORY) + sumLocalDirectoryFileBytes(DIRECTORIES_DIRECTORY)

		return {
			size,
			files,
			dirs
		}
	}

	public async removeItem(item: DriveItem): Promise<void> {
		await runOrThrow(async defer => {
			// The per-uuid lock keeps a removal from interleaving with a same-uuid reconcile/redownload
			// mid-pass — without it the delete can land between that pass's download and commit,
			// whose meta/index write then resurrects the item.
			// No storeMutex: it would make the removal wait for unrelated downloads.
			await this.enterStoreSection(defer, item.data.uuid)

			const isFile = isFileItem(item)
			let didDelete = false

			if (isFile) {
				const parentDirectory = new FileSystem.Directory(FileSystem.Paths.join(FILES_DIRECTORY.uri, item.data.uuid))

				if (parentDirectory.exists) {
					parentDirectory.delete()

					didDelete = true
				}

				this.invalidateStandaloneMeta(item.data.uuid)
			} else {
				// Trees live at directories/{topLevelUuid}: a nested or unknown uuid has no meta there,
				// so it stays a no-op. A tree with a corrupt meta is removeTreeDirectory's job.
				const directoryMeta = await this.readDirectoryMeta(item.data.uuid)

				if (directoryMeta && isDirectoryItem(directoryMeta.item)) {
					didDelete = this.deleteTree(item.data.uuid)
				}
			}

			if (didDelete) {
				// The disk changed — drop derived caches (and bump the mutation counter) HERE, like
				// every other mutator. updateIndex's no-mutation skip relies on mutators owning
				// their own invalidation; removeItem previously leaned on updateIndex's internal
				// invalidate for it.
				if (isFile) {
					this.invalidateStandaloneCaches()

					await this.commitIndex((files, uuidToTopLevel) => {
						// Still stored when a tree holds it too; its entry is then the tree's.
						if (!uuidToTopLevel.has(item.data.uuid)) {
							delete files[item.data.uuid]
						}
					})
				} else {
					this.invalidateCaches()

					await this.commitIndex()
				}

				// Optimistically prune the /offline virtual-root listing so the row
				// disappears without waiting for the next mount-driven refetch.
				// removeItem only operates on top-level entries, so the root list is
				// the only place where the removed item is directly visible.
				driveItemsQueryUpdate({
					params: {
						path: {
							type: "offline",
							uuid: null
						}
					},
					updater: prev => {
						if (!Array.isArray(prev)) {
							return prev
						}

						return prev.filter(driveItem => driveItem.data.uuid !== item.data.uuid)
					}
				})
			}
		})
	}

	// Looks up a file's local path: first checks standalone files/, then the owning directory tree's
	// uuid-keyed entries (O(1) lookup → join the entry's raw path).
	public async getLocalFile(item: DriveItem): Promise<FileSystem.File | null> {
		const cachedLocalFile = this.getLocalFileCache.get(item.data.uuid)

		if (cachedLocalFile) {
			return cachedLocalFile
		}

		if (!isFileItem(item)) {
			return null
		}

		const epoch = this.mutationCounter

		this.ensureDirectories()

		const index = await this.readIndex()
		const fileEntry = index.files[item.data.uuid]
		// Nested tree entries are flattened into index.files too — consult the uuid→top-level map
		// FIRST so their guaranteed-miss standalone stat is skipped (same uuid ⟹ same bytes, so
		// serving the tree copy is equally correct during a transient standalone/tree overlap).
		const uuidToTopLevel = await this.buildUuidToTopLevelIndex()
		const topLevelUuid = uuidToTopLevel.get(item.data.uuid)

		const tryStandalone = (): FileSystem.File | null => {
			if (!fileEntry || !isFileItem(fileEntry.item)) {
				return null
			}

			const name = fileEntry.item.data.decryptedMeta?.name ?? ""
			const safeName = diskName(name)
			const standaloneDirUri = FileSystem.Paths.join(FILES_DIRECTORY_URI, fileEntry.item.data.uuid)
			let file = new FileSystem.File(FileSystem.Paths.join(standaloneDirUri, safeName))

			// Earlier versions joined the raw name: "a/b.jpg" was stored in a subdirectory. Never look outside the item's own.
			if (safeName !== name && !file.exists) {
				const rawUri = FileSystem.Paths.join(standaloneDirUri, name)

				if (rawUri.startsWith(`${standaloneDirUri}/`)) {
					file = new FileSystem.File(rawUri)
				}
			}

			if (file.exists) {
				if (epoch === this.mutationCounter) {
					this.getLocalFileCache.set(item.data.uuid, file)
				}

				return file
			}

			return null
		}

		if (!topLevelUuid) {
			return tryStandalone()
		}

		const directoryMeta = await this.readDirectoryMeta(topLevelUuid)
		const entryMeta = directoryMeta?.entries[item.data.uuid]

		if (entryMeta && isFileItem(entryMeta.item)) {
			// Raw name-bearing path → separate constructor args, so expo's encoder runs on it.
			const foundFile = new FileSystem.File(DIRECTORIES_DIRECTORY_URI, topLevelUuid, entryMeta.path)

			if (foundFile.exists) {
				if (epoch === this.mutationCounter) {
					this.getLocalFileCache.set(item.data.uuid, foundFile)
				}

				return foundFile
			}
		}

		// Tree bytes missing (or tree meta unreadable): a standalone copy may still exist — keep
		// the old standalone-first behavior's reachability as a last resort.
		return tryStandalone()
	}
}

const offline = new Offline()

export default offline
