import type { SocketEvent, NonRootItemTagged } from "@filen/sdk-rs"
import { registerSocketHandler } from "@/lib/sdk/socket"
import { log } from "@/lib/log"
import {
	batchSocketEventPatches,
	driveListingQueryUpdate,
	driveListingQueryUpdateGlobal,
	findOwnedListingItem,
	flatListingQueryUpdate,
	flushListingCreates,
	onceListingPatchesLand,
	invalidateDirectoryName,
	invalidateDriveListings,
	invalidateFlatListing,
	markListingsStale,
	normalizeParentUuid,
	queueListingCreate,
	queuedTrashHolds
} from "@/features/drive/queries/drive"
import { narrowItem, withColor, withDirMeta, withFavorited, withFileMeta, type DriveItem } from "@/features/drive/lib/item"
import {
	currentRootUuid,
	insertIntoTrashListing,
	patchFavoritesListing,
	patchMovedItem,
	patchRestoredItem
} from "@/features/drive/lib/actions"
import { followDriveEventOnClipboard } from "@/features/drive/lib/clipboardSync"
import { pairContentSuccession } from "@/features/drive/lib/contentSuccession"
import {
	invalidatePhotosListing,
	markPhotosListingStale,
	patchPhotosFavorite,
	type PhotosEventScope
} from "@/features/photos/queries/photos"
import { isPhotoCandidate } from "@/features/photos/lib/predicate"
import { isDotFilenSystemFile } from "@/lib/dotFilen"
import { markAccountStale } from "@/queries/account"
import { useDriveStore } from "@/features/drive/store/useDriveStore"
import { markClipboardEventsMissed } from "@/features/drive/store/useDriveClipboardStore"
import { hasActiveDriveJobs, useTransfersStore } from "@/features/transfers/store/useTransfersStore"
import {
	emitPreviewFavoriteChanged,
	emitPreviewFileMetaChanged,
	emitPreviewFileRevised,
	emitPreviewFolderMetaChanged,
	emitPreviewItemMoved,
	emitPreviewItemRemoved,
	emitPreviewItemRestored,
	emitPreviewResync,
	keepPreviewEventsUntil
} from "@/features/preview/lib/previewReconcile"
import { emitBranchChange } from "@/features/drive/lib/branchChanges"
import { dropHeldEcho, holdUploadEcho, updateHeldEcho } from "@/features/drive/lib/uploadEchoes"

// The realtime DRIVE event handlers — a faithful port of filen-mobile's drive socketHandlers.ts
// SEMANTICS onto the wasm surface (flat discriminated `event.inner.type`), registered on the generic
// socket bridge. Web keeps no worker-side item cache like mobile's fileUuidToNormalFile map, so the two
// resolution strategies differ where a payload is sparse: an event that ships the full File/Dir splices
// it into its parent listing (the item's own `.parent`) if that listing has been read — a copy or an
// upload elsewhere creates items by the thousand under directories nobody has opened, and a listing made
// from them would sit in memory for the session and show as that directory's whole content until read; an event that ships only a uuid patches every
// currently-instantiated listing at once via driveListingQueryUpdateGlobal (the same fan-out actions.ts
// uses), which reaches whichever listing holds the row without a parent lookup. No invalidate-storm — every
// path is a targeted setQueryData, which a listing read under way also applies to what it returns.
//
// Alongside the listing-cache patch, an event that removes / rotates / renames an item also emits a
// previewReconcile signal so an OPEN preview pager (which steps a frozen snapshot the cache patch can't
// reach) advances/closes on removal, reseeds on a uuid rotation, and re-titles on a rename — the same
// same-client preview sync previewOverlay already runs after a local action, now driven by remote events.

type DriveSocketEvent = Extract<SocketEvent, { type: "drive" }>

// Registers the drive handlers on the generic bridge; returns the unregister fn. Called once by the authed
// shell's socket host. Only "drive" events reach handleDriveEvent — the registry routes by type.
export function registerDriveSocketHandlers(): () => void {
	const unregisterDrive = registerSocketHandler("drive", handleDriveEvent)
	const unregisterMalformed = registerSocketHandler("driveMalformed", markDriveEventsMissed)
	const unregisterReconnecting = registerSocketHandler("reconnecting", handleDriveReconnecting)
	const unregisterAuthSuccess = registerSocketHandler("authSuccess", handleDriveAuthSuccess)

	return () => {
		unregisterDrive()
		unregisterMalformed()
		unregisterReconnecting()
		unregisterAuthSuccess()
	}
}

// Drive events are what keep the listings, the photos listing and the clipboard fresh, so one that can't be
// decoded, or a drop that loses them, leaves them stale: each listing re-reads on its next mount, focus or
// reconnect, and the clipboard's items are looked up again before their next paste. The authSuccess that
// ends a drop also re-reads the mounted listings, since what changed meanwhile never arrived. The first
// authSuccess of a session re-reads nothing: a listing read before it doesn't count as current (drive.ts),
// so its next mount or focus reads it again. An open preview has no such next read, so every authSuccess looks the
// file on screen up: a version saved elsewhere before a slow first connect was never announced, as one saved during a drop.
let sawReconnecting = false

export function markDriveEventsMissed(): void {
	// What was received before the gap lands first: over a read made after it, it would bring back what left meanwhile.
	flushListingCreates()
	markListingsStale()

	markPhotosListingStale()
	markClipboardEventsMissed()
}

export function handleDriveReconnecting(): void {
	sawReconnecting = true

	markDriveEventsMissed()
}

export function handleDriveAuthSuccess(): void {
	if (sawReconnecting) {
		sawReconnecting = false

		invalidateDriveListings()
	}

	emitPreviewResync()
}

// Recents is a flat, cross-directory aggregation with its own key, which a new file joins with the batch
// its parent listing gets (queueListingCreate). Appending is enough for ordering: resolveEffectiveSort
// forces uploadDateDesc for the recents variant (lib/preferences.ts), so the row sorts to the top at
// render. A copy or an extract lands its files as fileNew events by the thousand; while one runs, or waits
// for its turn, recents is read once after the last job instead.
let recentsDeferred = false

function newFileJoinsRecents(): boolean {
	if (hasActiveDriveJobs(useTransfersStore.getState().transfers)) {
		recentsDeferred = true

		return false
	}

	return true
}

// Called as each drive job settles; only the last one standing reads.
export function flushDeferredRecents(): void {
	if (!recentsDeferred || hasActiveDriveJobs(useTransfersStore.getState().transfers)) {
		return
	}

	recentsDeferred = false

	invalidateFlatListing("recents")
}

// A row keeps its favorite, so one leaving the trash or replacing an edited or restored version rejoins
// Favorites alongside its parent listing. Only a restored directory's colour can be unknown.
function rejoinFavorites(item: DriveItem, colorKnown: boolean): void {
	if (item.data.favorited) {
		patchFavoritesListing(true, item, colorKnown)
	}
}

// ItemFavorite ships a NonRootItemTagged (the full item carrying its new favorited flag). Mobile's socket
// path handles only owned files/dirs here — shared/linked arms have no favorite toggle — so this narrows
// just those two and skips the rest. The base File/Dir shape is structurally assignable to narrowItem's
// input (the extra `type` tag is inert on the resulting item's `data`).
function narrowFavoriteItem(item: NonRootItemTagged): DriveItem | undefined {
	switch (item.type) {
		case "file":
		case "normalDir":
			return narrowItem(item)
		default:
			return undefined
	}
}

// Drive events that can add, remove or rename a photo; photosEventScope then narrows each to the part
// of the tree it touched, so a change outside the photos root skips the recursive refetch.
const PHOTOS_INVALIDATING_EVENT_TYPES: ReadonlySet<DriveSocketEvent["inner"]["type"]> = new Set([
	"fileNew",
	"fileMove",
	"folderMove",
	"fileTrash",
	"folderTrash",
	"fileRestore",
	"folderRestore",
	"fileArchived",
	"fileArchiveRestored",
	"fileDeletedPermanent",
	"folderDeletedPermanent",
	"fileMetadataChanged",
	"folderMetadataChanged",
	"deleteAll"
])

// null when the payload can't locate every end of the change, which always invalidates: a directory's move
// names only its destination, a permanently deleted dir may already be gone from the dir cache, and a file's new
// metadata may not be readable. A restore's other end is the trash.
function photosEventScope(inner: DriveSocketEvent["inner"]): PhotosEventScope | null {
	switch (inner.type) {
		case "fileNew":
			return { dirs: [inner.file.parent], item: inner.file.uuid, arrived: narrowItem(inner.file) }

		case "fileRestore":
			return { dirs: [inner.file.parent], item: inner.file.uuid }

		// The superseded uuid is the one a listing may hold; the restored file replaces it in place.
		case "fileArchiveRestored":
			return { dirs: [inner.file.parent], item: inner.currentUuid }

		// A move's old parent isn't in the payload, but a file that left the root matters only if listed.
		case "fileMove":
			return { dirs: [inner.file.parent], item: inner.file.uuid }

		case "fileTrash":
		case "fileArchived":
		case "fileDeletedPermanent":
			return { dirs: [], item: inner.uuid }

		case "fileMetadataChanged":
			return inner.metadata.type === "decoded" ? { dirs: [], item: inner.uuid, meta: inner.metadata } : null

		// Everything below the directory went with it, perhaps the photos root itself.
		case "folderTrash":
			return { dirs: [inner.parent], item: inner.uuid, trashedDir: true }

		case "folderRestore":
			return { dirs: [inner.dir.parent], item: inner.dir.uuid, restoredDir: true }

		// A rename leaves the dir where it was, so its own cached chain locates it.
		case "folderMetadataChanged":
			return { dirs: [inner.uuid], item: inner.uuid }

		default:
			return null
	}
}

// A file that isn't a photo can't join a photos listing by arriving, returning or moving, and can't be in
// one already; a listed photo superseded by a non-photo version leaves through its own fileArchived. Saves
// of non-photo files (a playlist or other `.filen` JSON) would otherwise re-walk a root that contains them.
// A uuid-only event naming a known `.filen` file (the version a save retired) can't concern photos either,
// and would otherwise cost another walk when it lands during one.
function cannotChangePhotos(inner: DriveSocketEvent["inner"]): boolean {
	switch (inner.type) {
		case "fileNew":
		case "fileRestore":
		case "fileMove":
			return !isPhotoCandidate(narrowItem(inner.file))

		case "fileArchived":
		case "fileTrash":
		case "fileDeletedPermanent":
			return isDotFilenSystemFile(inner.uuid)

		default:
			return false
	}
}

// Drive events that move the account's storage used or versioned storage. Trashing and restoring don't:
// trashed items keep counting until deleted. A new version arrives as fileNew, its predecessor as
// fileArchived.
const ACCOUNT_STORAGE_EVENT_TYPES: ReadonlySet<DriveSocketEvent["inner"]["type"]> = new Set([
	"fileNew",
	"fileArchived",
	"fileArchiveRestored",
	"fileDeletedPermanent",
	"folderDeletedPermanent",
	"trashEmpty",
	"deleteAll",
	"deleteVersioned"
])

// An item a user trashed, here or anywhere else (an archive job's "move originals to trash" included),
// left every normal listing and JOINED the trash's own listing (actions.ts's trashItems patches both halves
// the same way). Purged from the selection so the count / select-all toggle / bulk ops never target a
// ghost. The payload carries no row, so the one for the trash insert is read out of a cached listing BEFORE
// the removal fan-out strips it — with no cached copy anywhere, only the removal applies and the trash
// listing refetches on its next mount or focus. A shared-in item its owner trashed leaves the shared
// listing without ever landing here.
export function applyItemTrashed(uuid: string, kind: "file" | "directory"): void {
	useDriveStore.getState().removeFromSelection([uuid])

	dropHeldEcho(uuid)

	// The echo of this client's own trash still queued carries the SDK's post-trash row already, and a
	// re-delivered event finds the first one's row queued, so neither the lookup (which would land the queue)
	// nor an insert is needed, and the trash keeps it.
	const trashed = queuedTrashHolds(uuid) ? undefined : findOwnedListingItem(uuid)

	// The trash never loses the row: the insert below replaces a same-uuid row itself, and leaves the listing untouched
	// when it already holds this very row (the echo of this client's own trash). With no row known, a first read of the
	// trash under way would otherwise drop the one it returns: a trash made here left every cached listing before its
	// echo.
	driveListingQueryUpdateGlobal({ type: "remove", uuid }, ({ variant }) => variant !== "trash")

	if (trashed !== undefined) {
		// A file row carries no colour an outdated listing could have missed.
		insertIntoTrashListing(trashed.item, trashed.current || trashed.item.type === "file")
	}

	// A preview open on the trashed item advances to a neighbour or closes.
	emitPreviewItemRemoved(uuid)

	// A route through the trashed directory leaves it (branchChanges.ts).
	if (kind === "directory") {
		emitBranchChange({ type: "trashed", uuid })
	}
}

// The item is gone for good — purge selection, strip it from every listing, and drop it from an open
// preview (advance to a neighbour, or close once it was the only slot).
export function applyItemDeleted(uuid: string): void {
	useDriveStore.getState().removeFromSelection([uuid])
	dropHeldEcho(uuid)
	driveListingQueryUpdateGlobal({ type: "remove", uuid })
	emitPreviewItemRemoved(uuid)
}

// The version a restore puts back takes the place of the one it supersedes, as the server's recents would list it. One
// update, as a replacement that a read under way gathers with later changes to the restored uuid would escape them; a
// file Recents didn't list stays out of it.
function patchRestoredVersionInRecents(item: DriveItem, supersededUuid: string): void {
	flatListingQueryUpdate("recents", rows =>
		rows.some(row => row.data.uuid === supersededUuid)
			? rows.filter(row => row.data.uuid !== item.data.uuid).map(row => (row.data.uuid === supersededUuid ? item : row))
			: rows
	)
}

export function handleDriveEvent(event: DriveSocketEvent): void {
	batchSocketEventPatches(() => {
		keepPreviewEventsUntil(onceListingPatchesLand, () => {
			applyDriveEvent(event)
		})
	})
}

function applyDriveEvent(event: DriveSocketEvent): void {
	const inner = event.inner
	const rootUuid = currentRootUuid()

	if (PHOTOS_INVALIDATING_EVENT_TYPES.has(inner.type) && !cannotChangePhotos(inner)) {
		invalidatePhotosListing(photosEventScope(inner))
	}

	// No event carries the new totals, so a change from any device marks the account for its next focus
	// or mount instead of waiting out its stale time (queries/account.ts).
	if (ACCOUNT_STORAGE_EVENT_TYPES.has(inner.type)) {
		markAccountStale()
	}

	const succession = pairContentSuccession(inner)

	// The clipboard follows its items, and a trashed or deleted item leaves it.
	followDriveEventOnClipboard(event, succession)

	// Its fileNew was announced below as it came, without the uuid it retired.
	if (succession?.successorFirst === true) {
		emitPreviewFileRevised({ item: narrowItem(succession.file), retiredUuid: succession.retiredUuid, repeat: true })
	}

	switch (inner.type) {
		case "fileNew": {
			// A brand-new file — spliced into its parent listing, where a same-name/same-uuid stale row makes
			// way so a re-delivered event never duplicates, and into Recents, which it joins by definition
			// (mobile inserts unconditionally too).
			const item = narrowItem(inner.file)
			const parentUuid = normalizeParentUuid(inner.file.parent, rootUuid)
			const recent = newFileJoinsRecents()

			// The echo of this tab's own upload waits for that upload's result (uploadEchoes.ts).
			if (!holdUploadEcho(parentUuid, item, recent)) {
				queueListingCreate(parentUuid, item, { recent })
			}

			rejoinFavorites(item, true)
			// A save anywhere, this editor's own included, lands as a new file of the same lineage: an open
			// preview of that lineage decides what to do with it.
			emitPreviewFileRevised({ item, ...(succession === null ? {} : { retiredUuid: succession.retiredUuid }) })

			break
		}

		case "fileRestore": {
			const { item } = patchRestoredItem(narrowItem(inner.file), rootUuid)

			rejoinFavorites(item, true)
			// The item left the trash listing — a trash preview open on it advances to a neighbour or closes.
			emitPreviewItemRestored(item.data.uuid)

			break
		}

		case "fileArchiveRestored": {
			const restored = narrowItem(inner.file)
			// A restore never changes the favorite, while the payload carries the flag the version had when it was
			// superseded: the row it replaces has the right one, or the restored row where a restore made here landed first.
			const row = findOwnedListingItem(inner.currentUuid) ?? findOwnedListingItem(restored.data.uuid)
			const item = row === undefined ? restored : withFavorited(restored, row.item.data.favorited)

			dropHeldEcho(inner.currentUuid)

			// A version restore rotates the file's uuid: drop both the restored uuid (if a stale copy lingers)
			// and the superseded current uuid, then splice the fresh file into its parent.
			for (const uuid of [item.data.uuid, inner.currentUuid]) {
				driveListingQueryUpdateGlobal({ type: "remove", uuid }, ({ variant }) => variant !== "recents")
			}

			patchRestoredVersionInRecents(item, inner.currentUuid)
			driveListingQueryUpdate(normalizeParentUuid(inner.file.parent, rootUuid), { type: "upsert", items: [item] })
			rejoinFavorites(item, true)
			// Never waits for the window: a version delete reads the listing to spare the file's live version.
			flushListingCreates()
			// A preview open on the superseded uuid moves to the restored file, asking first over unsaved edits.
			emitPreviewFileRevised({ item, previousUuid: inner.currentUuid })

			break
		}

		case "folderSubCreated": {
			queueListingCreate(normalizeParentUuid(inner.dir.parent, rootUuid), narrowItem(inner.dir))

			break
		}

		// The SDK builds a directory's restore and move payloads with the default colour; the shared patches
		// keep the colour a current listing holds.
		case "folderRestore": {
			const { item, colorKnown } = patchRestoredItem(narrowItem(inner.dir), rootUuid)

			rejoinFavorites(item, colorKnown)
			emitPreviewItemRestored(item.data.uuid)

			break
		}

		case "fileMove": {
			const item = narrowItem(inner.file)

			dropHeldEcho(item.data.uuid)
			// The File carries its NEW parent; web keeps no item cache to look up the OLD parent, so the patch
			// fans out to wherever the row was cached.
			patchMovedItem(item, rootUuid)
			// A preview open on it follows it there, or, opened from a directory's listing, which the item left,
			// advances or closes unless it holds unsaved edits.
			emitPreviewItemMoved(item)

			break
		}

		case "folderMove": {
			const item = narrowItem(inner.dir)

			patchMovedItem(item, rootUuid)
			emitPreviewItemRemoved(item.data.uuid)

			break
		}

		case "fileTrash":
		case "folderTrash": {
			// A fileTrash carrying `newUUID` is NOT a user trash: the SDK documents it as an edit on a
			// versioning-disabled account, the twin of fileArchived, whose successor arrives as its own
			// fileNew. It gets fileArchived's treatment — drop the superseded row and nothing else. Inserting
			// it into the trash listing would show a just-saved file as trashed, and removing it from the
			// preview would yank that file out from under the user mid-save.
			if (inner.type === "fileTrash" && inner.newUUID !== undefined) {
				useDriveStore.getState().removeFromSelection([inner.uuid])
				dropHeldEcho(inner.uuid)
				driveListingQueryUpdateGlobal({ type: "remove", uuid: inner.uuid })

				break
			}

			applyItemTrashed(inner.uuid, inner.type === "fileTrash" ? "file" : "directory")

			break
		}

		case "fileArchived": {
			// A content save rotates the file's uuid: the OLD uuid is archived into version history and the
			// successor arrives as its own fileNew. The file itself lives on, so an open preview KEEPS its
			// slot (removing it here would yank the just-saved file out from under the user and collapse the
			// pager); the successor's fileNew is what moves the preview on to the new version. Only the
			// LISTING drops the superseded row; its fileNew replacement splices in beside it.
			useDriveStore.getState().removeFromSelection([inner.uuid])
			dropHeldEcho(inner.uuid)
			driveListingQueryUpdateGlobal({ type: "remove", uuid: inner.uuid })

			// Without a successor the lineage is retired (another file moved in over it): the preview drops the
			// file, or asks about its unsaved edits, as for a delete, so a later save never lands as a version
			// of the file that replaced it.
			if (inner.newUUID === undefined) {
				emitPreviewItemRemoved(inner.uuid)
			}

			break
		}

		case "fileDeletedPermanent":
		case "folderDeletedPermanent": {
			// A fileDeletedPermanent with `versioned` deleted one archived VERSION, not the file — its
			// `uuid` names that version and the live file lives on, so nothing here may fire. Acting on it
			// would strip a still-existing file from any listing cached under a pre-rotation uuid, and yank
			// an open preview still holding that frozen slot (see fileArchived).
			if (inner.type === "fileDeletedPermanent" && inner.versioned) {
				break
			}

			applyItemDeleted(inner.uuid)

			break
		}

		case "fileMetadataChanged": {
			driveListingQueryUpdateGlobal({
				type: "replace",
				uuid: inner.uuid,
				replace: row => withFileMeta(row, inner.metadata)
			})
			updateHeldEcho(inner.uuid, row => withFileMeta(row, inner.metadata))
			// A preview open on this file re-derives its header title from the fresh meta (rename).
			emitPreviewFileMetaChanged(inner.uuid, inner.metadata)

			break
		}

		case "folderMetadataChanged": {
			driveListingQueryUpdateGlobal({
				type: "replace",
				uuid: inner.uuid,
				replace: row => withDirMeta(row, inner.meta)
			})
			invalidateDirectoryName(inner.uuid)
			emitPreviewFolderMetaChanged(inner.uuid, inner.meta)

			break
		}

		case "folderColorChanged": {
			driveListingQueryUpdateGlobal({
				type: "replace",
				uuid: inner.uuid,
				replace: row => withColor(row, inner.color)
			})

			break
		}

		case "itemFavorite": {
			const item = narrowFavoriteItem(inner.item)

			if (item !== undefined) {
				// Attribute refresh wherever the row is already cached, taking only the flag and colour so a
				// shared row keeps its arm and sharing context…
				driveListingQueryUpdateGlobal({
					type: "replace",
					uuid: item.data.uuid,
					replace: row => {
						const flagged = withFavorited(row, item.data.favorited)

						return item.type === "directory" ? withColor(flagged, item.data.color) : flagged
					}
				})
				updateHeldEcho(item.data.uuid, row => withFavorited(row, item.data.favorited))
				// …plus the Favorites root's own membership add/remove, which a replace-only fan-out can never
				// do (mobile does both arms too). The payload item carries its NEW favorited flag and the
				// server's colour.
				patchFavoritesListing(item.data.favorited, item, true)

				// How a favorite set anywhere else reaches the photos grid.
				patchPhotosFavorite(item)
				// And an open preview's header star.
				emitPreviewFavoriteChanged(item.data.uuid, item.data.favorited)
			}

			break
		}

		case "trashEmpty": {
			flatListingQueryUpdate("trash", () => [])

			break
		}

		case "deleteAll":
		case "deleteVersioned": {
			// Account-wide bulk operations with no per-item payload — a blanket cache wipe from an ambiguous
			// signal would be riskier than re-reading the listings (mobile leaves these unhandled).
			// What is queued lands first: over the new reads it would bring back what is gone.
			log.warn("socket", "drive event not cache-patched", inner.type)
			flushListingCreates()
			invalidateDriveListings()

			break
		}

		default: {
			// Exhaustive over the wasm DriveEvent union — a new variant fails to compile here until mapped.
			log.error("socket", "unhandled drive event", (inner as { type: string }).type)

			break
		}
	}
}
