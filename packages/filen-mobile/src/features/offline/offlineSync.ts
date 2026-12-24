import {
	run,
	Semaphore,
	driveItemName,
	errorMessage,
	isGoneOrTrashed as isGoneOrTrashedShared,
	isGoneListingErrorKind,
	isListingDegraded,
	isSyncableContextTag,
	classifyParentLookup,
	filesByNameKey,
	sharedRootFilesByNameKey,
	shareIdentityFromRole,
	vanishedFileVerdict,
	type SharingRoleLike
} from "@filen/shared"
import logger from "@/lib/logger"
import { AppState } from "react-native"
import * as FileSystem from "expo-file-system"
import { onlineManager } from "@tanstack/react-query"
import NetInfo from "@react-native-community/netinfo"
import {
	ErrorKind,
	AnyDirWithContext,
	AnyDirWithContext_Tags,
	AnyNormalDir,
	AnySharedDir_Tags,
	type File as SdkFile,
	type ParentUuid
} from "@filen/sdk-rs"
import auth from "@/lib/auth"
import reachability from "@/lib/reachability"
import secureStore from "@/lib/secureStore"
import offline from "@/features/offline/offline"
import transfers from "@/features/transfers/transfers"
import { stoppedByLeaving } from "@/features/transfers/leftForeground"
import useOfflineStore from "@/features/offline/store/useOffline.store"
import {
	parentCacheKey,
	shouldSkipOfflineSyncForConnection,
	makeSyncError,
	createSyncErrorCollector,
	expectedFileSize,
	getTreeMetaSize,
	selectBackgroundTrees,
	OFFLINE_SYNC_WIFI_ONLY_SECURE_STORE_KEY,
	OFFLINE_BACKGROUND_STANDALONE_FILE_CAP,
	type OfflineParent,
	type OfflineSyncError,
	type OfflineSyncErrorKind
} from "@/features/offline/offlineHelpers"
import {
	unwrapDirMeta,
	unwrapFileMeta,
	unwrappedDirIntoDriveItem,
	unwrappedFileIntoDriveItem,
	unwrapParentUuid,
	type UnwrapDirMetaResult,
	type UnwrapFileMetaResult
} from "@/lib/sdkUnwrap"
import { isNetworkClassError, isTlsVerificationError, unwrapSdkError } from "@/lib/sdkErrors"
import { serializeEquals } from "@/lib/serializer"
import { OFFLINE_FILES_DIRECTORY } from "@/lib/storageRoots"
import { isFileItem } from "@/features/drive/driveSelectors"
import type { DriveItem } from "@/types"
import { AUTO_SYNC_MIN_INTERVAL_MS } from "@/constants"

type AuthedSdkClient = Awaited<ReturnType<typeof auth.getSdkClients>>["authedSdkClient"]

function syncErrorForItem(item: DriveItem, topLevelUuid: string | null, kind: OfflineSyncErrorKind, message: string): OfflineSyncError {
	return makeSyncError({
		itemUuid: item.data.uuid,
		topLevelUuid,
		name: driveItemName(item),
		itemType: item.type,
		kind,
		message
	})
}

// A broken meta whose parent could not be resolved usually stays that way for a while (the parent
// was deleted, or sits outside anything resolvable), so automatic passes skip its lookups for this
// long instead of repeating 1-2 requests on every foreground/reconnect. Short, so a real fix heals
// promptly; manual passes bypass it.
export const HEAL_BACKOFF_MS = 5 * 60 * 1000

// Keyed by the broken uuid; holds the error the attempt produced so a skipped pass still shows it.
type HealBackoff = Map<string, { at: number; error: OfflineSyncError }>

// One fetched + indexed parent listing, shared by the shared-trees pass and the standalone-files
// pass (deduped by parentCacheKey). A parent that is remotely gone/revoked (FolderNotFound /
// WrongPassword) is positive evidence its stored children are gone; any other listing failure is
// inconclusive — affected items are skipped with a `listing` error and retried next pass.
// Resolution of an own-cloud parent uuid into the AnyDirWithContext the offline metas store, plus
// the ONE-LEVEL trash-containment signal (user decision: one level, not an ancestor walk). The
// backend keeps resolving items INSIDE a trashed directory as alive with a normal Uuid parent-tag
// — only the parent dir's OWN parent-tag reveals the trash — so checking just the item used to
// keep trash-contained offline copies forever.
//   resolved       — parent context built (the account root needs no request and can never be
//                    trashed; any other uuid resolves via ONE getDirOptional, cached per pass)
//   trashContained — the parent dir itself resolved with a Trash parent-tag: the item lives
//                    inside a trashed directory ⇒ trash policy applies (remove the local copy)
//   unresolvable   — no parent uuid, or the parent resolved to undefined (permanently deleted
//                    while the child still resolves — undecidable): callers keep their stored
//                    parent / previous behavior, never guess and never delete
//   failed         — the lookup request itself failed (network): inconclusive, `listing` error,
//                    retried next pass
type OwnParentResolution =
	| {
			status: "resolved"
			parent: OfflineParent
	  }
	| {
			status: "trashContained"
	  }
	| {
			status: "unresolvable"
	  }
	| {
			status: "failed"
			message: string
	  }

// One-per-pass dedup of parent lookups (several trees/standalones can share a parent). Keyed by
// parent uuid; promise-valued so concurrently syncing items share the in-flight request.
type ParentContextCache = Map<string, Promise<OwnParentResolution>>

// Built once per pass and handed to every per-item method.
type SyncPassContext = {
	authedSdkClient: AuthedSdkClient
	parentContextCache: ParentContextCache
	thorough: boolean
	background: boolean
	signal: AbortSignal
	pushError: (error: OfflineSyncError) => void
	pushErrors: (errors: OfflineSyncError[]) => void
	// A download was cut off or a request failed on the network: the pass is not stamped as completed,
	// so the next automatic trigger retries instead of falling into the min-interval. `networkFailed` also
	// lets an automatic sync() that joined the pass run after it; a cut-off download may be the user's cancel.
	markIncomplete: (networkFailed?: boolean) => void
	// Same, for a caught error: only one about the network path (a rejected certificate is a captive portal
	// or a proxy) can pass on its own.
	noteFailure: (error: unknown) => void
}

type ParentListingState =
	| {
			status: "ok"
			files: {
				// byUuid intentionally includes undecryptable entries — existence needs no decrypted
				// name, and an undecryptable meta alone must never cause a deletion.
				byUuid: Map<string, UnwrapFileMetaResult>
				// byName requires a decrypted name; keys are nameCollisionKey (backend names are
				// case-insensitively unique per directory).
				byName: Map<string, UnwrapFileMetaResult>
			}
			// Scan errors or listed files with unreadable metadata: an unread file may be the new
			// version of a vanished one, so a degraded listing never deletes.
			degraded: boolean
			dirs: {
				byUuid: Map<string, UnwrapDirMetaResult>
			}
	  }
	| {
			status: "gone"
	  }
	| {
			status: "failed"
			message: string
	  }

type SyncItemArgs = {
	item: DriveItem
	parent: OfflineParent
	listingState: ParentListingState | undefined
}

// Trash policy (shared isGoneOrTrashed from @filen/shared): a getDirOptional / getFileOptional
// result whose parent tag is Trash means the item is trashed ⇒ remove the local copy, same as a
// deleted (undefined) result. Permanently deleted items resolve to undefined instead of a Trash tag.

// Linked-context items are excluded from sync entirely (no error spam): linked listings are
// unsupported for sync and by-uuid lookups only work on user-owned items. Storing from linked
// contexts keeps working — the stored bytes are simply a snapshot.
function isLinkedParent(parent: OfflineParent): boolean {
	return typeof parent !== "string" && !isSyncableContextTag(parent.tag)
}

// Own-cloud items (Normal-tagged parent context) support getDirOptional/getFileOptional fallbacks
// (move-following, meta rebuild). Shared-in items do not — they use listing-based flows only.
function isOwnCloudParent(parent: OfflineParent): boolean {
	return typeof parent !== "string" && parent.tag === AnyDirWithContext_Tags.Normal
}

// Whether the refreshed item differs from the stored one in a field that changes under a kept uuid and that
// a view shows or an action needs (stableUuid: copying; metas of old versions lack it). Field by field: a
// stored item went through JSON, so a whole-item compare never settles (dropped undefined keys, the hash's
// ArrayBuffer) and would rewrite the meta on every pass.
function hasStaleFields(stored: DriveItem, fresh: DriveItem): boolean {
	if (stored.type === "file" && fresh.type === "file") {
		return (
			stored.data.favorited !== fresh.data.favorited ||
			stored.data.stableUuid !== fresh.data.stableUuid ||
			stored.data.canMakeThumbnail !== fresh.data.canMakeThumbnail ||
			stored.data.decryptedMeta?.mime !== fresh.data.decryptedMeta?.mime ||
			stored.data.decryptedMeta?.created !== fresh.data.decryptedMeta?.created ||
			stored.data.decryptedMeta?.modified !== fresh.data.decryptedMeta?.modified
		)
	}

	if (stored.type === "directory" && fresh.type === "directory") {
		return (
			stored.data.favorited !== fresh.data.favorited ||
			!serializeEquals(stored.data.color, fresh.data.color) ||
			stored.data.decryptedMeta?.created !== fresh.data.decryptedMeta?.created
		)
	}

	return false
}

// Shared listings return subdirectories without the share role the drive listing stamps on them, and nested
// directories of a stored tree resolve only through the role of its root. The stored parent context has it.
function withSharingRole(item: DriveItem, stored: DriveItem, parent: OfflineParent): DriveItem {
	if (item.type !== "sharedDirectory" || typeof parent === "string" || parent.tag !== AnyDirWithContext_Tags.Shared) {
		return item
	}

	return {
		...item,
		data: {
			...item.data,
			sharingRole: (stored.type === "sharedDirectory" ? stored.data.sharingRole : undefined) ?? parent.inner[0].shareInfo
		}
	}
}

function storedStableUuid(item: DriveItem): string | undefined {
	return "stableUuid" in item.data ? item.data.stableUuid : undefined
}

// One native stat, not the index: the index is rebuilt only at the end of a pass.
function hasStandaloneDirectory(uuid: string): boolean {
	return new FileSystem.Directory(FileSystem.Paths.join(OFFLINE_FILES_DIRECTORY.uri, uuid)).exists
}

// The current file behind a stored own-cloud one, undefined when it is gone. By lineage: a lookup by uuid
// answers a superseded version as if it were alive, with its old name and parent. Metas without a stableUuid
// take it from that answer.
async function lookupCurrentFile(client: AuthedSdkClient, item: DriveItem, signal: AbortSignal): Promise<SdkFile | undefined> {
	const stableUuid = storedStableUuid(item)

	if (stableUuid !== undefined) {
		return await client.getFileByStableUuidOptional(stableUuid, {
			signal
		})
	}

	const file = await client.getFileOptional(item.data.uuid, {
		signal
	})

	if (isGoneOrTrashed(file) || file.stableUuid === undefined) {
		return file
	}

	return await client.getFileByStableUuidOptional(file.stableUuid, {
		signal
	})
}

// Trash policy: a remote that no longer resolves, or resolves with a Trash parent-tag, loses its
// local copy. The predicate's narrowing is only meaningful on the false branch.
function isGoneOrTrashed(remote: { parent: ParentUuid } | undefined): remote is undefined {
	return isGoneOrTrashedShared(remote)
}

// A listing failure that is positive evidence the parent itself is remotely gone (FolderNotFound)
// or its share access was revoked (WrongPassword) — both mean the stored children are gone for us.
function isGoneListingError(error: unknown): boolean {
	const unwrappedSdkError = unwrapSdkError(error)

	// uniffi ErrorKind is numeric; the reverse map gives the name the shared rule compares.
	return isGoneListingErrorKind(unwrappedSdkError ? ErrorKind[unwrappedSdkError.kind()] : undefined)
}

// Top-level offline sync orchestrator. Decides WHAT changed remotely (pure uuid decisions — file
// uuids rotate on every content change, so there are NO timestamp comparisons anywhere) and
// delegates every filesystem mutation to the lock-taking Offline methods (clearBarrier + per-uuid
// lock + storeMutex), so clearAll/store/sync interleavings stay safe.
//
// Pass modes (manual ⟹ thorough):
//   - AUTOMATIC passes (app start / foreground / reconnect) are INDEX-ONLY: they trust the offline
//     metas as local truth — reconcileTree performs no per-entry disk stats and the standalone
//     heal stat is skipped. Listing-driven decisions (rename/move/version adoption/deletion) still
//     apply on every pass; external deletion/corruption of stored bytes is detected only on
//     thorough passes or lazily at file access (getLocalFile stats; previews fall back).
//   - THOROUGH passes (user-explicit triggers: offline-screen "Sync now" + pull-to-refresh) are
//     DISK-VERIFIED: reconcileTree stat-checks every tree entry (size-checked for files) and the
//     standalone heal (missing/truncated data re-downloads in place) runs. reconcileTree also
//     self-escalates a single tree to the disk-verified view when leftover .sync-tmp-* temps prove
//     a crashed mutation pass, regardless of the pass mode.
//
// One pass (runPass):
//   1. Gates: abort signal, onlineManager, Wi-Fi-only setting (all passes incl. manual). With the
//      setting on, a switch to mobile data also aborts a running pass; a pass stopped or skipped
//      for it resumes as an automatic pass once another network is up.
//   2. Normal trees (own cloud): one getDirOptional per tree root, unless a parent listing made for
//      step 3 holds it (absent from it → the by-uuid lookup still decides). undefined/trashed → remove;
//      alive → ONE-LEVEL trash-containment gate (the tree's parent dir resolved via a per-pass
//      cached getDirOptional; a trash-tagged parent ⇒ the tree lives inside a trashed folder ⇒
//      remove — items inside trashed dirs keep resolving alive, so the item's own parent-tag
//      alone misses this); renamed/moved, or another shown field changed → updateTreeRootMeta (the
//      move re-anchor reuses the gate's parent lookup); then one hash-idempotent reconcileTree
//      (thorough follows the pass mode).
//   3. Shared trees + ALL standalone-file parents: ONE deduped listing per unique parent
//      (listDir/listSharedDir/listInSharedRoot). FolderNotFound/WrongPassword ⇒ children removed;
//      other failures ⇒ `listing` errors, items skipped (NO deletions on errors).
//   4. Standalone files: present byUuid → heal (missing/size-mismatched data re-downloads in
//      place; THOROUGH passes only — automatic passes trust the meta and skip the stat) then
//      rename/meta refresh; vanished → byName version adoption (store new uuid FIRST, remove old
//      only once storeFile reports the new copy durably stored — an aborted store keeps the old
//      copy, no error) → own-cloud by-stableUuid lookup: move-follow, version adoption under a new
//      name or parent, trash/delete (a move INTO a trash-contained parent counts as trashed) →
//      shared ⇒ remove.
//   5. Broken standalone metas: rebuild own-cloud alive items via getFileOptional (meta rewrite
//      only when the data file exists at the remote meta's exact size, redownload otherwise —
//      wrong-size bytes are never blessed), remove trashed/deleted/trash-contained leftovers.
//      Broken TREE metas analogously via getDirOptional: alive → one reconcileTree rebuilds the
//      meta around the existing bytes (an unreadable meta yields an empty local view in BOTH
//      modes); trashed/deleted/trash-contained/undecidable → removeTreeDirectory. An item whose
//      parent stayed unresolvable is not looked up again for HEAL_BACKOFF_MS on automatic passes
//      (its error stays on the surface); thorough (manual) passes always look.
//   6. Finish: one updateIndex, replace useOfflineStore.syncErrors, stamp lastCompletedAt (cleared
//      instead when a network failure or a cut-off download left the pass incomplete).
//
// Coalescing: concurrent sync() calls join the in-flight pass; auto passes within
// AUTO_SYNC_MIN_INTERVAL_MS of the last completed pass no-op; manual bypasses the interval.
// A manual sync() that joins an in-flight AUTO pass awaits that index-only pass as-is — no queue,
// no mid-flight upgrade (the next explicit manual trigger gets its thorough pass; lastCompletedAt
// is stamped by the joined pass like any other completion). An automatic foreground sync() that
// joined a pass which a network failure or leaving the app left incomplete runs one automatic pass after
// it: its trigger (a reconnect, a return to the app) may be what that part was waiting for. A download the
// user cancelled stays cancelled until the next trigger.
export class OfflineSync {
	private readonly syncMutex = new Semaphore(1)
	// Per-session, bounded by the number of broken metas: pruned every heal to the uuids still broken.
	private readonly standaloneHealBackoff: HealBackoff = new Map()
	private readonly treeHealBackoff: HealBackoff = new Map()
	private inFlight: Promise<void> | null = null
	// Whether the in-flight pass was started by a background caller (see cancelBackground).
	private inFlightBackground = false
	// Whether an automatic foreground sync() joined the in-flight pass.
	private joinedInFlight = false
	private lastCompletedAt = 0
	private abortController = new AbortController()
	// Set while a pass stopped or skipped on mobile data waits for another network. Outlives that pass;
	// `ready` keeps a network that returned while the stopped pass still unwinds.
	private pendingResume: { unsubscribe: () => void; ready: boolean } | null = null

	public cancel(): void {
		this.clearPendingResume()
		this.abortPass()
	}

	private abortPass(): void {
		this.abortController.abort()
		this.abortController = new AbortController()
	}

	private clearPendingResume(): void {
		this.pendingResume?.unsubscribe()
		this.pendingResume = null
	}

	// Its own interface listener: a direct switch from mobile data to Wi-Fi never goes offline, so the
	// reconnect listener does not see it.
	private resumeOffCellular(): void {
		// The work is still open, so an earlier completed pass must not coalesce the resume away.
		this.lastCompletedAt = 0

		if (this.pendingResume) {
			return
		}

		this.pendingResume = {
			ready: false,
			unsubscribe: reachability.subscribeInterface(() => {
				if (this.pendingResume) {
					this.pendingResume.ready =
						reachability.getInterfaceConnected() !== false && reachability.getInterfaceType() !== "cellular"

					this.resumeWhenReady()
				}
			})
		}
	}

	private resumeWhenReady(): void {
		if (!this.pendingResume?.ready || this.inFlight) {
			return
		}

		this.clearPendingResume()
		this.startFollowUp()
	}

	private startFollowUp(): void {
		// In the background the next foreground transition starts the pass.
		if (AppState.currentState !== "active") {
			return
		}

		this.sync().catch(e => {
			logger.warn("offline-sync", "Follow-up sync failed", { error: e })
		})
	}

	/**
	 * Aborts the in-flight pass only if a BACKGROUND caller started it; for the background task's deadline
	 * and expiration. A background phase that joined a pass the user started must not cancel it.
	 */
	public cancelBackground(): void {
		if (this.inFlight && this.inFlightBackground) {
			this.cancel()
		}
	}

	public async sync({ manual, background }: { manual?: boolean; background?: boolean } = {}): Promise<void> {
		if (this.inFlight) {
			// Coalescing join (accepted, do NOT queue): a manual sync() arriving while an AUTO pass
			// is in flight joins that index-only pass without upgrading it to thorough — the user's
			// next explicit trigger runs its own thorough pass. lastCompletedAt semantics are
			// unchanged: the joined pass stamps completion exactly like the pass it is. This extends
			// to BACKGROUND passes (rare — needs an active user during an OS background window, e.g.
			// foregrounding mid-run): a joined manual sync gets that budgeted partial pass, which
			// does NOT stamp lastCompletedAt, so the next auto/manual trigger is not suppressed.
			if (!manual && !background) {
				this.joinedInFlight = true
			}

			return this.inFlight
		}

		// Background passes count as automatic for the min-interval gate: an OS wake-up shortly
		// after a completed foreground pass has nothing new to do.
		if (!manual && Date.now() - this.lastCompletedAt < AUTO_SYNC_MIN_INTERVAL_MS) {
			return
		}

		// manual ⟹ thorough: user-explicit passes are disk-verified, automatic
		// passes trust the metas. background ⟹ BUDGETED (see runPass): tree selection is gated
		// by meta size and standalone files are capped, so an OS background window never pays a
		// deep tree's full listing.
		let retryable = false

		this.inFlightBackground = background === true
		this.inFlight = this.runPass({
			thorough: manual === true,
			background: background === true,
			onRetryable: () => {
				retryable = true
			}
		}).catch(e => {
			logger.error("offline-sync", "Sync pass threw unexpectedly", { error: e })

			throw e
		}).finally(() => {
			const followUp = retryable && this.joinedInFlight

			this.inFlight = null
			this.inFlightBackground = false
			this.joinedInFlight = false

			this.resumeWhenReady()

			if (followUp && !this.inFlight) {
				this.startFollowUp()
			}
		})

		return this.inFlight
	}

	// Resolves an own-cloud parent uuid into the AnyDirWithContext the offline metas store: the
	// account root builds the Root context exactly like the drive feature does (no request), any
	// other uuid resolves via ONE getDirOptional — deduped per pass through parentContextCache.
	// The same lookup doubles as the one-level trash-containment check: a parent dir whose OWN
	// parent-tag is Trash means the item lives inside a trashed directory (see OwnParentResolution).
	private async resolveOwnParentContext(
		{ authedSdkClient, parentContextCache, signal, noteFailure }: SyncPassContext,
		parentUuid: string | null
	): Promise<OwnParentResolution> {
		if (!parentUuid) {
			return {
				status: "unresolvable"
			}
		}

		const root = authedSdkClient.root()

		if (parentUuid === root.uuid) {
			// The account root can never be trashed — no request needed.
			return {
				status: "resolved",
				parent: new AnyDirWithContext.Normal(new AnyNormalDir.Root(root))
			}
		}

		const cached = parentContextCache.get(parentUuid)

		if (cached) {
			return cached
		}

		const resolution = (async (): Promise<OwnParentResolution> => {
			const parentLookup = await run(async () =>
				authedSdkClient.getDirOptional(parentUuid, {
					signal
				})
			)

			if (!parentLookup.success) {
				noteFailure(parentLookup.error)

				return {
					status: "failed",
					message: errorMessage(parentLookup.error)
				}
			}

			const parentDir = parentLookup.data
			const verdict = classifyParentLookup(parentDir, false)

			// With isAccountRoot false, "alive" implies a defined parentDir; the undefined check only narrows.
			if (verdict === "unresolvable" || parentDir === undefined) {
				return {
					status: "unresolvable"
				}
			}

			if (verdict === "trashContained") {
				return {
					status: "trashContained"
				}
			}

			return {
				status: "resolved",
				parent: new AnyDirWithContext.Normal(new AnyNormalDir.Dir(parentDir))
			}
		})()

		parentContextCache.set(parentUuid, resolution)

		return resolution
	}

	// Fetches ONE listing per unique parent (deduped by parentCacheKey) using the SDK call that
	// matches the parent's context. Aborted parents simply stay absent from the map — their items
	// are skipped silently this pass.
	private async fetchParentListings(
		{ authedSdkClient, signal, noteFailure }: SyncPassContext,
		parents: OfflineParent[]
	): Promise<Map<string, ParentListingState>> {
		const uniqueParents = new Map<string, OfflineParent>()

		for (const parent of parents) {
			const key = parentCacheKey(parent)

			if (!uniqueParents.has(key)) {
				uniqueParents.set(key, parent)
			}
		}

		const listings = new Map<string, ParentListingState>()

		await Promise.all(
			Array.from(uniqueParents.entries()).map(async ([key, parent]) => {
				if (signal.aborted) {
					return
				}

				const listResult = await run(async () => {
					if (parent === "sharedInRoot") {
						return await authedSdkClient.listInSharedRoot({
							signal
						})
					}

					switch (parent.tag) {
						case AnyDirWithContext_Tags.Normal: {
							return await authedSdkClient.listDir(parent.inner[0], {
								signal
							})
						}

						case AnyDirWithContext_Tags.Shared: {
							switch (parent.inner[0].dir.tag) {
								case AnySharedDir_Tags.Dir:
								case AnySharedDir_Tags.Root: {
									return await authedSdkClient.listSharedDir(parent.inner[0].dir, parent.inner[0].shareInfo, {
										signal
									})
								}

								default: {
									throw new Error("Unsupported shared directory type for listing")
								}
							}
						}

						default: {
							throw new Error("Unsupported directory type for listing")
						}
					}
				})

				if (!listResult.success) {
					if (isGoneListingError(listResult.error)) {
						listings.set(key, {
							status: "gone"
						})
					} else {
						noteFailure(listResult.error)

						listings.set(key, {
							status: "failed",
							message: errorMessage(listResult.error)
						})
					}

					return
				}

				const unwrappedFiles = listResult.data.files.map(file => unwrapFileMeta(file))
				const filesByUuid = new Map<string, UnwrapFileMetaResult>()
				let unreadableListedFiles = 0

				for (const unwrapped of unwrappedFiles) {
					filesByUuid.set(unwrapped.file.uuid, unwrapped)

					if (!unwrapped.meta) {
						unreadableListedFiles++
					}
				}

				const filesByName = filesByNameKey(unwrappedFiles, unwrapped => unwrapped.meta?.name ?? null)

				const dirsByUuid = new Map<string, UnwrapDirMetaResult>()

				for (const dir of listResult.data.dirs) {
					const unwrapped = unwrapDirMeta(dir)

					dirsByUuid.set(unwrapped.uuid, unwrapped)
				}

				listings.set(key, {
					status: "ok",
					files: {
						byUuid: filesByUuid,
						byName: filesByName
					},
					degraded: isListingDegraded({
						scanErrors: 0,
						unreadableListedFiles
					}),
					dirs: {
						byUuid: dirsByUuid
					}
				})
			})
		)

		return listings
	}

	// One stored own-cloud tree root: by-uuid lookup decides deleted/trashed/renamed/moved, then a
	// single reconcileTree converges the tree contents. The alive path additionally resolves the
	// tree's REMOTE parent once (cached per pass; the account root needs no request) — both the
	// one-level trash-containment gate (a tree whose CONTAINING dir was trashed vanishes from
	// listings while still resolving alive itself) and the move re-anchor reuse that single lookup.
	// A failed lookup (tree or parent) is inconclusive — record a `listing` error and keep
	// everything (NO deletions on errors).
	private async syncNormalTree(ctx: SyncPassContext, { item, parent, listingState }: SyncItemArgs): Promise<void> {
		const { authedSdkClient, signal, pushError, noteFailure } = ctx

		if (item.type !== "directory") {
			return
		}

		// A clean listing of the stored parent that still holds the tree answers presence, name and
		// parent from a request the pass made anyway. Anything else (absent: moved or deleted;
		// parent gone, failed or not listed) goes to the by-uuid lookup, which follows moves — a
		// vanished old parent is no proof the tree is gone.
		const listed = listingState?.status === "ok" ? listingState.dirs.byUuid.get(item.data.uuid) : undefined
		const lookup =
			listed && !listed.shared
				? {
						success: true as const,
						data: listed.dir
					}
				: await run(async () =>
						authedSdkClient.getDirOptional(item.data.uuid, {
							signal
						})
					)

		if (!lookup.success) {
			noteFailure(lookup.error)
			pushError(syncErrorForItem(item, item.data.uuid, "listing", errorMessage(lookup.error)))

			return
		}

		const remoteDir = lookup.data

		if (isGoneOrTrashed(remoteDir)) {
			await offline.removeItem(item)

			return
		}

		// One-level trash containment: the tree itself resolves alive, but its parent dir may sit
		// in trash (trashed dirs keep resolving their children as alive). At most one extra request
		// per tree per pass (deduped via parentContextCache; trees are few — acceptable).
		const remoteParentUuid = unwrapParentUuid(remoteDir.parent)
		const parentResolution = await this.resolveOwnParentContext(ctx, remoteParentUuid)

		if (parentResolution.status === "trashContained") {
			// The containing directory was trashed ⇒ the tree is trash-contained. Trash policy:
			// remove the local copy, exactly like a trashed tree root. No reconcile.
			await offline.removeItem(item)

			return
		}

		if (parentResolution.status === "failed") {
			// The parent's trash state could not be determined — inconclusive, like a failed tree
			// lookup: record a `listing` error, keep everything, retry next pass.
			pushError(syncErrorForItem(item, item.data.uuid, "listing", parentResolution.message))

			return
		}

		const unwrapped = unwrapDirMeta(remoteDir)
		let currentItem: DriveItem = item
		let resolvedParent = parent

		// An undecryptable remote meta alone never causes damage: keep reconciling with the stored
		// item (its meta was decryptable at store time) and skip the rename/move handling.
		if (unwrapped.meta) {
			const updated = unwrappedDirIntoDriveItem(unwrapped)
			const nameChanged = item.data.decryptedMeta?.name !== unwrapped.meta.name
			const storedParentUuid = unwrapParentUuid(item.data.parent)
			const parentChanged = storedParentUuid !== remoteParentUuid

			currentItem = updated

			if (nameChanged || parentChanged || hasStaleFields(item, updated)) {
				if (parentChanged && parentResolution.status === "resolved") {
					// Move-following: re-anchor the stored parent context (reusing the trash-gate
					// lookup — no second request). An unresolvable parent keeps the OLD stored
					// parent — the next pass retries the re-anchor.
					resolvedParent = parentResolution.parent
				}

				await offline.updateTreeRootMeta({
					uuid: item.data.uuid,
					item: updated,
					parent: resolvedParent
				})
			}
		}

		await this.reconcileTree(ctx, {
			directory: currentItem,
			parent: resolvedParent
		})
	}

	// Converges one stored tree and collects what it reports. A tree cut off by a cancel reports no error of
	// its own, one that failed on the network does (degraded ones describe the remote, not the attempt).
	private async reconcileTree(
		{ thorough, background, signal, pushErrors, markIncomplete }: SyncPassContext,
		args: { directory: DriveItem; parent: OfflineParent; onlyIfBroken?: boolean }
	): Promise<void> {
		let incomplete = false

		const errors = await offline.reconcileTree({
			...args,
			skipIndexUpdate: true,
			thorough,
			background,
			signal,
			onIncomplete: () => {
				incomplete = true

				markIncomplete()
			}
		})

		if (incomplete) {
			markIncomplete(errors.some(error => !error.degraded))
		}

		pushErrors(errors)
	}

	// One stored shared-in tree root: shared items support no by-uuid fallbacks, so presence in the
	// parent listing is the only signal. Gone/revoked parent or absence from a clean listing is
	// positive evidence ⇒ remove; any other listing failure ⇒ `listing` error, keep everything.
	private async syncListedTree(
		ctx: SyncPassContext,
		{ item, parent, listingState }: SyncItemArgs
	): Promise<void> {
		const { pushError } = ctx

		if (!listingState) {
			// Listing skipped (aborted) — silently leave this tree for the next pass.
			return
		}

		if (listingState.status === "failed") {
			pushError(syncErrorForItem(item, item.data.uuid, "listing", listingState.message))

			return
		}

		if (listingState.status === "gone") {
			await offline.removeItem(item)

			return
		}

		const present = listingState.dirs.byUuid.get(item.data.uuid)

		if (!present) {
			await offline.removeItem(item)

			return
		}

		const currentItem = withSharingRole(present.meta ? unwrappedDirIntoDriveItem(present) : item, item, parent)
		const renamed = present.meta && item.data.decryptedMeta && present.meta.name !== item.data.decryptedMeta.name
		// Earlier versions wrote metas without the role; reconcileTree leaves the meta of an unchanged tree alone.
		const roleRestored =
			item.type === "sharedDirectory" &&
			!item.data.sharingRole &&
			currentItem.type === "sharedDirectory" &&
			currentItem.data.sharingRole !== undefined

		if (renamed || roleRestored) {
			// Refresh the meta item, keep the stored parent (shared items are never move-followed).
			await offline.updateTreeRootMeta({
				uuid: item.data.uuid,
				item: currentItem,
				parent
			})
		}

		await this.reconcileTree(ctx, {
			directory: currentItem,
			parent
		})
	}

	// Replaces a stored standalone file with its new version: the new uuid is stored FIRST, the old copy goes
	// only once the new one is durably stored. The user can remove the item before or during that download;
	// then nothing may be left of either (a copy of the new version that was there before stays).
	private async adoptNewVersion(
		{ background, signal, pushError, markIncomplete, noteFailure }: SyncPassContext,
		{ item, version, parent }: { item: DriveItem; version: DriveItem; parent: OfflineParent }
	): Promise<void> {
		if (!hasStandaloneDirectory(item.data.uuid)) {
			return
		}

		const storedBefore = hasStandaloneDirectory(version.data.uuid)
		const adoption = await run(async () =>
			offline.storeFile({
				file: version,
				parent,
				skipIndexUpdate: true,
				background,
				signal
			})
		)

		if (!adoption.success) {
			noteFailure(adoption.error)
			pushError(syncErrorForItem(item, null, "download", errorMessage(adoption.error)))

			return
		}

		if (!adoption.data) {
			// Aborted mid-download (not an error): nothing was stored for the new uuid, so the
			// old copy MUST survive. The next pass retries the adoption.
			markIncomplete()

			return
		}

		if (!hasStandaloneDirectory(item.data.uuid)) {
			if (!storedBefore) {
				await offline.removeItem(version)
			}

			return
		}

		await offline.removeItem(item)
	}

	// Own-cloud fallback for a standalone file that vanished from its parent's view (absent from a
	// clean listing, or the parent itself is gone): the lineage's current file decides (ONE lookup, two
	// for a meta without a stableUuid). Moved to another own-cloud directory → re-anchor the stored
	// parent context and keep the copy (renameStandaloneFile rewrites the meta incl. parent and
	// renames the data file when the name changed too). A different uuid → a new version that was also
	// renamed or moved: adopt it under ITS parent. The parent dir itself in trash (one-level
	// containment) ⇒ remove like any trashed item. Trashed/deleted → remove. Lookup failure →
	// `listing` error, keep everything (retried next pass). Alive but undecryptable → never a
	// deletion signal; keep untouched.
	private async followStandaloneFile(ctx: SyncPassContext, { item, parent }: { item: DriveItem; parent: OfflineParent }): Promise<void> {
		const { authedSdkClient, signal, pushError, noteFailure } = ctx

		const lookup = await run(async () => lookupCurrentFile(authedSdkClient, item, signal))

		if (!lookup.success) {
			noteFailure(lookup.error)
			pushError(syncErrorForItem(item, null, "listing", errorMessage(lookup.error)))

			return
		}

		const remoteFile = lookup.data

		if (isGoneOrTrashed(remoteFile)) {
			await offline.removeItem(item)

			return
		}

		const unwrappedRemote = unwrapFileMeta(remoteFile)

		if (!unwrappedRemote.meta) {
			// Alive but undecryptable — never a deletion signal; keep the local copy untouched.
			return
		}

		const updated = unwrappedFileIntoDriveItem(unwrappedRemote)
		const parentResolution = await this.resolveOwnParentContext(ctx, unwrapParentUuid(remoteFile.parent))

		if (parentResolution.status === "trashContained") {
			// Moved INTO a trashed directory: the file vanished from listings for good — remove the
			// local copy instead of re-anchoring it to a parent that lives in trash.
			await offline.removeItem(item)

			return
		}

		if (remoteFile.uuid !== item.data.uuid) {
			if (parentResolution.status !== "resolved") {
				// Never stored under the old parent, whose listing does not hold it. Retried next pass.
				pushError(
					syncErrorForItem(
						item,
						null,
						"listing",
						parentResolution.status === "failed"
							? parentResolution.message
							: "Could not resolve the parent directory of a new offline file version"
					)
				)

				return
			}

			await this.adoptNewVersion(ctx, {
				item,
				version: updated,
				parent: parentResolution.parent
			})

			return
		}

		// Re-anchor the stored parent context; on an unresolvable/failed parent keep the OLD stored
		// parent — the next pass retries.
		await offline.renameStandaloneFile({
			item: updated,
			parent: parentResolution.status === "resolved" ? parentResolution.parent : parent
		})
	}

	// One stored standalone file. Decision order for a uuid vanished from its (clean) parent
	// listing: byName version adoption → own-cloud by-uuid move-follow/trash/delete → shared ⇒
	// positive evidence of removal. All those decisions are LISTING-driven and run on every pass;
	// only the disk-stat heal below is gated on `thorough`.
	private async syncStandaloneFile(ctx: SyncPassContext, { item, parent, listingState }: SyncItemArgs): Promise<void> {
		const { thorough, signal, pushError, markIncomplete, noteFailure } = ctx

		if (!isFileItem(item)) {
			return
		}

		if (!listingState) {
			// Listing skipped (aborted) — silently leave this file for the next pass.
			return
		}

		if (listingState.status === "failed") {
			pushError(syncErrorForItem(item, null, "listing", listingState.message))

			return
		}

		if (listingState.status === "gone") {
			// A gone/revoked parent is positive evidence only for SHARED items (no by-uuid
			// fallbacks exist on foreign accounts). An OWN-cloud file may have been MOVED elsewhere
			// before its old parent vanished — give it the same by-uuid move-follow that a
			// vanished-from-a-clean-listing file gets before concluding removal.
			if (isOwnCloudParent(parent)) {
				await this.followStandaloneFile(ctx, {
					item,
					parent
				})

				return
			}

			await offline.removeItem(item)

			return
		}

		const present = listingState.files.byUuid.get(item.data.uuid)

		if (present) {
			// Alive in place (same uuid ⟹ identical bytes). An undecryptable remote meta falls
			// back to the stored item (same uuid ⟹ same bytes).
			const refreshed = present.meta ? unwrappedFileIntoDriveItem(present) : item
			const currentItem = isFileItem(refreshed) ? refreshed : item

			// Standalone heal — THOROUGH passes only: the missing/truncated-data stat is disk
			// verification, which automatic passes skip (they trust the meta; file access stats
			// lazily via getLocalFile and previews fall back to download). When it runs, heal goes
			// BEFORE rename: the index still reflects pre-pass disk state, and
			// redownloadStandaloneFile already writes the refreshed name + meta — a
			// missing-and-renamed file needs only the one download.
			if (thorough) {
				const localFile = await offline.getLocalFile(item)
				const expectedSize = expectedFileSize(currentItem)

				// A meta-size mismatch alone is not damage: meta sizes are client-supplied and the
				// remote content can genuinely be shorter than claimed. Bytes matching the RECORDED
				// delivered size (written at store/heal time) are blessed — re-downloading them can
				// only ever produce the same shortfall again, forever. The record read only runs on
				// the already-mismatched path, never for healthy files.
				const needsHeal =
					localFile === null ||
					(localFile.size !== expectedSize &&
						localFile.size !== (await offline.getStandaloneRecordedDiskSize(item.data.uuid)))

				if (needsHeal) {
					const heal = await run(async () =>
						offline.redownloadStandaloneFile({
							item: currentItem,
							parent,
							signal
						})
					)

					if (!heal.success) {
						noteFailure(heal.error)
						pushError(
							makeSyncError({
								itemUuid: item.data.uuid,
								topLevelUuid: null,
								name: currentItem.data.decryptedMeta?.name ?? item.data.uuid,
								itemType: item.type,
								kind: "download",
								message: errorMessage(heal.error)
							})
						)
					} else if (!heal.data) {
						markIncomplete()
					}

					return
				}
			}

			if (
				present.meta &&
				item.data.decryptedMeta &&
				(present.meta.name !== item.data.decryptedMeta.name || (isOwnCloudParent(parent) && hasStaleFields(item, currentItem)))
			) {
				await offline.renameStandaloneFile({
					item: currentItem,
					parent
				})
			}

			return
		}

		// Vanished from the listing. (a) Same name key under a different uuid ⇒ new version of this
		// file: adopt the new uuid FIRST, drop the old copy only once the new one is durably stored.
		// The shared-in root lists every sharer's files, so there only the sharer's single file of that
		// name counts.
		const sharerOf = (file: object): bigint | null =>
			"sharingRole" in file ? (shareIdentityFromRole(file.sharingRole as SharingRoleLike | undefined)?.userId ?? null) : null
		const byName =
			parent === "sharedInRoot"
				? sharedRootFilesByNameKey(
						listingState.files.byUuid.values(),
						{
							name: item.data.decryptedMeta?.name ?? null,
							sharer: sharerOf(item.data)
						},
						match => match.meta?.name ?? null,
						match => sharerOf(match.file)
					)
				: listingState.files.byName
		const verdict = vanishedFileVerdict(
			{
				uuid: item.data.uuid,
				name: item.data.decryptedMeta?.name ?? null
			},
			byName,
			match => match.file.uuid,
			{
				followable: isOwnCloudParent(parent),
				lineageKnown: storedStableUuid(item) !== undefined,
				degraded: listingState.degraded
			}
		)

		if (verdict.kind === "adopt") {
			await this.adoptNewVersion(ctx, {
				item,
				version: unwrappedFileIntoDriveItem(verdict.match),
				parent
			})

			return
		}

		// (b) No name match. In a degraded listing (scan errors or unreadable listed files) an unread
		// file may be the new version, so the copy stays for the next pass unless its lineage can tell.
		if (verdict.kind === "keep") {
			logger.debug("offline-sync", "Kept a vanished standalone file: its parent listing is degraded", {
				uuid: item.data.uuid
			})

			return
		}

		// Shared-in items support no by-uuid fallback — vanished from a clean listing is positive
		// evidence the item is gone for us. Own-cloud items get the by-uuid move-follow/trash/delete
		// decision.
		if (verdict.kind === "remove") {
			await offline.removeItem(item)

			return
		}

		await this.followStandaloneFile(ctx, {
			item,
			parent
		})
	}

	// Standalone files/{uuid} dirs whose meta is missing/undecodable: rebuild own-cloud alive items
	// from getFileOptional — a meta rewrite when the data file still exists AT the remote meta's
	// exact size, a full redownload otherwise (no bytes: crash/aborted-adoption residue; wrong-size
	// bytes: partial/stale residue that must never be blessed with a fresh meta); remove trashed/
	// deleted/trash-contained/undecidable leftovers; leave lookup failures for the next pass.
	// Prunes the backoff to the uuids still broken and returns those to look up this pass; the rest
	// re-surface their last error. Thorough passes look up everything.
	private healCandidates(
		{ thorough, pushError }: SyncPassContext,
		{ uuids, backoff }: { uuids: string[]; backoff: HealBackoff }
	): Set<string> {
		const broken = new Set(uuids)

		for (const uuid of backoff.keys()) {
			if (!broken.has(uuid)) {
				backoff.delete(uuid)
			}
		}

		if (thorough) {
			return broken
		}

		const now = Date.now()

		for (const uuid of uuids) {
			const entry = backoff.get(uuid)

			if (entry && now - entry.at < HEAL_BACKOFF_MS) {
				broken.delete(uuid)
				pushError(entry.error)
			}
		}

		return broken
	}

	private async healBrokenStandalones(ctx: SyncPassContext): Promise<void> {
		const { authedSdkClient, signal, markIncomplete } = ctx

		await this.healBroken(ctx, {
			entries: await offline.listBrokenStandaloneUuids(),
			backoff: this.standaloneHealBackoff,
			itemType: "file",
			topLevelUuidOf: () => null,
			label: "healBrokenStandalones",
			unresolvedMessage: "Could not resolve the parent directory of a broken offline file meta",
			// Annotated so TRemote is inferred from the lookup, not the wider unwrap signature.
			lookup: (uuid: string) =>
				authedSdkClient.getFileOptional(uuid, {
					signal
				}),
			unwrap: unwrapFileMeta,
			toDriveItem: unwrappedFileIntoDriveItem,
			remove: uuid => offline.removeStandaloneDirectory(uuid),
			rebuild: async ({ hasDataFile, dataFileSize }, rebuilt, parent) => {
				if (hasDataFile && dataFileSize === expectedFileSize(rebuilt)) {
					// Bytes exist at the EXPECTED size — the cheap meta rewrite blesses them in
					// place (and corrects a stale on-disk name).
					await offline.renameStandaloneFile({
						item: rebuilt,
						parent
					})

					return
				}

				// No bytes on disk (crash/aborted-adoption residue), or bytes whose size diverges
				// from the remote meta (partial download residue) — never bless wrong-size bytes
				// with a fresh meta. Redownload writes bytes AND meta.
				const downloaded = await offline.redownloadStandaloneFile({
					item: rebuilt,
					parent,
					signal,
					onlyIfBroken: true
				})

				if (!downloaded) {
					markIncomplete()
				}
			}
		})
	}

	// Stored tree directories/{uuid} dirs whose meta is missing/empty/undecodable (crash or
	// aborted-pass residue — nothing lists them, so without this they linger invisibly forever):
	// one getDirOptional decides. Alive → rebuild the root item from the remote dir, resolve its
	// parent context, and run ONE reconcileTree over the existing bytes (the unreadable-meta path:
	// empty local view in BOTH pass modes, hash-idempotent download skips healthy bytes, meta
	// rebuilt from the listing — near-free; `thorough` simply follows the pass mode).
	// Trashed/deleted/trash-contained/undecidable → removeTreeDirectory. Lookup failure →
	// `listing` error, dir left for the next pass.
	private async healBrokenTrees(ctx: SyncPassContext): Promise<void> {
		const { authedSdkClient, signal } = ctx
		const brokenTrees = await offline.listBrokenTreeUuids()

		await this.healBroken(ctx, {
			entries: brokenTrees.map(uuid => ({
				uuid
			})),
			backoff: this.treeHealBackoff,
			itemType: "directory",
			topLevelUuidOf: uuid => uuid,
			label: "healBrokenTrees",
			unresolvedMessage: "Could not resolve the parent directory of a broken offline tree meta",
			lookup: (uuid: string) =>
				authedSdkClient.getDirOptional(uuid, {
					signal
				}),
			unwrap: unwrapDirMeta,
			toDriveItem: unwrappedDirIntoDriveItem,
			remove: uuid => offline.removeTreeDirectory(uuid),
			rebuild: (_entry, rebuilt, parent) =>
				this.reconcileTree(ctx, {
					directory: rebuilt,
					parent,
					onlyIfBroken: true
				})
		})
	}

	// Shared body of both heals: one own-cloud lookup per broken uuid decides remove vs rebuild.
	private async healBroken<TEntry extends { uuid: string }, TRemote extends { parent: ParentUuid }, TUnwrapped extends { meta: { name: string } | null }>(
		ctx: SyncPassContext,
		{
			entries,
			backoff,
			itemType,
			topLevelUuidOf,
			label,
			unresolvedMessage,
			lookup,
			unwrap,
			toDriveItem,
			remove,
			rebuild
		}: {
			entries: TEntry[]
			backoff: HealBackoff
			itemType: DriveItem["type"]
			topLevelUuidOf: (uuid: string) => string | null
			label: string
			unresolvedMessage: string
			lookup: (uuid: string) => Promise<TRemote | undefined>
			unwrap: (remote: TRemote) => TUnwrapped
			toDriveItem: (unwrapped: TUnwrapped) => DriveItem
			remove: (uuid: string) => Promise<void>
			rebuild: (entry: TEntry, rebuilt: DriveItem, parent: OfflineParent) => Promise<void>
		}
	): Promise<void> {
		const { signal, pushError, noteFailure } = ctx
		const candidates = this.healCandidates(ctx, {
			uuids: entries.map(entry => entry.uuid),
			backoff
		})

		await Promise.all(
			entries.map(async entry => {
				const { uuid } = entry

				if (signal.aborted || !candidates.has(uuid)) {
					return
				}

				// Settled one way or another below unless the parent stays unresolvable.
				backoff.delete(uuid)

				const topLevelUuid = topLevelUuidOf(uuid)
				let resolvedName: string | undefined

				const result = await run(async () => {
					const lookupResult = await run(async () => lookup(uuid))

					if (!lookupResult.success) {
						noteFailure(lookupResult.error)
						pushError(
							makeSyncError({
								itemUuid: uuid,
								topLevelUuid,
								name: uuid,
								itemType,
								kind: "listing",
								message: errorMessage(lookupResult.error)
							})
						)

						return
					}

					const remote = lookupResult.data

					if (isGoneOrTrashed(remote)) {
						await remove(uuid)

						return
					}

					const unwrappedRemote = unwrap(remote)

					if (!unwrappedRemote.meta) {
						// Alive but undecryptable: with no readable local meta AND no decryptable
						// remote name there is nothing to rebuild a meta around — undecidable, so
						// the orphaned dir is removed (standalone self-heal).
						await remove(uuid)

						return
					}

					resolvedName = unwrappedRemote.meta.name

					const rebuilt = toDriveItem(unwrappedRemote)
					const parentResolution = await this.resolveOwnParentContext(ctx, unwrapParentUuid(remote.parent))

					if (parentResolution.status === "trashContained") {
						// The parent dir sits in trash (one-level containment): the item is
						// trash-contained — remove the leftover dir instead of rebuilding it inside
						// trash (a tree would re-download bytes every pass).
						await remove(uuid)

						return
					}

					if (parentResolution.status !== "resolved") {
						// A broken meta has no stored parent to fall back to — leave the dir for the
						// next pass instead of writing a meta with a guessed parent.
						const error = makeSyncError({
							itemUuid: uuid,
							topLevelUuid,
							name: unwrappedRemote.meta.name,
							itemType,
							kind: "listing",
							message: unresolvedMessage
						})

						pushError(error)

						// A failed request is transient and retried next pass; an unresolvable parent
						// (deleted, or none) is not, so back off.
						if (parentResolution.status === "unresolvable") {
							backoff.set(uuid, { at: Date.now(), error })
						}

						return
					}

					await rebuild(entry, rebuilt, parentResolution.parent)
				})

				if (!result.success) {
					noteFailure(result.error)
					logger.error("offline-sync", `${label}: repair threw`, { uuid, name: resolvedName ?? uuid, error: errorMessage(result.error) })

					pushError(
						makeSyncError({
							itemUuid: uuid,
							topLevelUuid,
							name: resolvedName ?? uuid,
							itemType,
							kind: "store",
							message: errorMessage(result.error)
						})
					)
				}
			})
		)
	}

	// onRetryable: the pass reached its end, but the network or leaving the app left work a retry can finish.
	private async runPass({
		thorough,
		background,
		onRetryable
	}: {
		thorough: boolean
		background: boolean
		onRetryable: () => void
	}): Promise<void> {
		await run(
			async defer => {
				await this.syncMutex.acquire()

				defer(() => {
					this.syncMutex.release()
				})

				useOfflineStore.getState().setSyncing(true)

				defer(() => {
					useOfflineStore.getState().setSyncing(false)
				})

				logger.info("offline-sync", "Sync pass started", { thorough, background })

				const signal = this.abortController.signal

				if (signal.aborted || !onlineManager.isOnline()) {
					return
				}

				// Respect the "Sync offline files on Wi-Fi only" setting (default off → always sync).
				// Mirrors camera upload: applies to ALL passes including manual ones; only a metered
				// cellular connection is blocked. Skip the NetInfo round-trip when the setting is off.
				const wifiOnly = (await secureStore.get<boolean>(OFFLINE_SYNC_WIFI_ONLY_SECURE_STORE_KEY)) === true

				if (wifiOnly) {
					// Subscribed before the check, so no switch falls between the two.
					defer(
						reachability.subscribeInterface(() => {
							if (
								!signal.aborted &&
								shouldSkipOfflineSyncForConnection({
									wifiOnly,
									connectionType: reachability.getInterfaceType()
								})
							) {
								logger.info("offline-sync", "Sync pass stopped on mobile data")

								this.abortPass()
								this.resumeOffCellular()
							}
						})
					)

					const connectionType = (await NetInfo.fetch()).type

					if (signal.aborted) {
						return
					}

					if (
						shouldSkipOfflineSyncForConnection({
							wifiOnly,
							connectionType
						})
					) {
						this.resumeOffCellular()

						return
					}
				}

				// This pass does the work a stopped one left; a budgeted background pass does not.
				if (!background) {
					this.clearPendingResume()
				}

				const { errors, push: pushError, pushAll: pushErrors } = createSyncErrorCollector()
				// The scope this pass's downloads start under; leaving the app replaces it.
				const transferScope = transfers.scopeSignal(background)
				let incomplete = false
				let networkFailed = false
				const markIncomplete = (failed = false): void => {
					incomplete = true
					networkFailed ||= failed
				}
				const noteFailure = (error: unknown): void => {
					if (isNetworkClassError(error) || isTlsVerificationError(error)) {
						markIncomplete(true)
					}
				}

				const [files, { directories: trees }, { authedSdkClient }] = await Promise.all([
					offline.listFiles(),
					offline.listDirectories(),
					auth.getSdkClients()
				])

				// Single-pass partition (was four .filter passes over the same arrays).
				let syncableFiles: typeof files = []
				let normalTrees: typeof trees = []
				let listedTrees: typeof trees = []
				const listingParents: OfflineParent[] = []

				for (const file of files) {
					if (!isLinkedParent(file.parent)) {
						syncableFiles.push(file)
					}
				}

				for (const tree of trees) {
					if (isLinkedParent(tree.parent)) {
						continue
					}

					if (tree.item.type === "directory") {
						normalTrees.push(tree)
					} else {
						listedTrees.push(tree)
					}
				}

				// BACKGROUND budgets: the per-tree recursive listing is all-or-nothing, so
				// the pass gates WHICH trees run — smallest .filenmeta first (one native
				// stat per tree, no parsing) under a per-tree size cap and a cumulative
				// budget — and caps standalone files. Skipped items simply wait for the
				// next foreground pass; updateIndex below is a full-state rebuild from the
				// on-disk metas, so a partial pass still commits a consistent index.
				if (background) {
					const selected = selectBackgroundTrees(
						[...normalTrees, ...listedTrees].map(tree => ({
							uuid: tree.item.data.uuid,
							metaSize: getTreeMetaSize(tree.item.data.uuid)
						}))
					)

					normalTrees = normalTrees.filter(tree => selected.has(tree.item.data.uuid))
					listedTrees = listedTrees.filter(tree => selected.has(tree.item.data.uuid))
					syncableFiles = syncableFiles.slice(0, OFFLINE_BACKGROUND_STANDALONE_FILE_CAP)
				}

				for (const tree of listedTrees) {
					listingParents.push(tree.parent)
				}

				for (const file of syncableFiles) {
					listingParents.push(file.parent)
				}

				const ctx: SyncPassContext = {
					authedSdkClient,
					// ONE deduped getDirOptional per unique parent uuid for the trash-containment gate /
					// re-anchor lookups (several trees and standalones can share a parent).
					parentContextCache: new Map(),
					thorough,
					background,
					signal,
					pushError,
					pushErrors,
					markIncomplete,
					noteFailure
				}

				// ONE deduped listing per unique parent, shared by the shared-trees pass and the
				// standalone-files pass. Own-cloud trees never add their parent: that listing fetches and
				// decrypts every entry there (often the root), where their by-uuid lookups cost ~1 KB each.
				// A parent listed anyway answers its trees for free.
				const parentListings = await this.fetchParentListings(ctx, listingParents)

				// Unexpected per-item failures (lock/setup errors thrown by the offline methods) are
				// converted into `store` errors so one bad item never aborts the whole pass.
				const runGuarded = async ({
					item,
					topLevelUuid,
					fn
				}: {
					item: DriveItem
					topLevelUuid: string | null
					fn: () => Promise<void>
				}): Promise<void> => {
					if (signal.aborted) {
						return
					}

					const result = await run(fn)

					if (!result.success) {
						noteFailure(result.error)
						pushError(syncErrorForItem(item, topLevelUuid, "store", errorMessage(result.error)))
					}
				}

				await Promise.all([
					...normalTrees.map(async ({ item, parent }) =>
						runGuarded({
							item,
							topLevelUuid: item.data.uuid,
							fn: () =>
								this.syncNormalTree(ctx, {
									item,
									parent,
									listingState: parentListings.get(parentCacheKey(parent))
								})
						})
					),
					...listedTrees.map(async ({ item, parent }) =>
						runGuarded({
							item,
							topLevelUuid: item.data.uuid,
							fn: () =>
								this.syncListedTree(ctx, {
									item,
									parent,
									listingState: parentListings.get(parentCacheKey(parent))
								})
						})
					),
					...syncableFiles.map(async ({ item, parent }) =>
						runGuarded({
							item,
							topLevelUuid: null,
							fn: () =>
								this.syncStandaloneFile(ctx, {
									item,
									parent,
									listingState: parentListings.get(parentCacheKey(parent))
								})
						})
					)
				])

				// Heals are FOREGROUND work: a broken tree's repair runs a full reconcileTree
				// on it regardless of size (the meta is unreadable, so the size gate can't
				// see it) — exactly the unbounded cost a background window must not pay.
				if (!background) {
					await Promise.all([
						this.healBrokenStandalones(ctx),
						this.healBrokenTrees(ctx)
					])
				}

				if (signal.aborted) {
					// Aborted mid-pass: don't touch the error surface or the completion stamp. Stopped on
					// mobile data (cancel() clears pendingResume), the app stays in use and the resume may
					// be hours away, so what this pass stored has to reach the index now. On a cancel
					// (logout/teardown/background deadline) removeItem already reindexed its own deletions
					// and everything else re-converges next pass.
					if (this.pendingResume) {
						await offline.updateIndex()
					}

					return
				}

				// Tree reconciles and version adoptions ran with skipIndexUpdate — ONE index rebuild
				// commits the pass.
				await offline.updateIndex()

				// Background passes are PARTIAL by design: replacing the session error surface
				// would clear foreground-surfaced errors for items the pass never touched, and
				// stamping lastCompletedAt would suppress the next foreground auto pass's full
				// run. Both are foreground-pass semantics only.
				if (!background) {
					// Session error surface is rebuilt every pass (stale errors clear on success).
					useOfflineStore.getState().setSyncErrors(errors)

					this.lastCompletedAt = incomplete ? 0 : Date.now()
				}

				if (incomplete && !signal.aborted && (networkFailed || stoppedByLeaving(transferScope))) {
					onRetryable()
				}

				logger.info("offline-sync", "Sync pass completed", { thorough, errorCount: errors.length, incomplete })
			},
			{
				throw: true
			}
		)
	}
}

const offlineSync = new OfflineSync()

export default offlineSync
