import type { DriveItem } from "@/types"
import cache from "@/lib/cache"
import copyActivity from "@/features/drive/copyActivity"
import {
	driveItemsQueryIsReadForNormalParent,
	driveItemsQueryUpsertManyForNormalParent,
	driveItemsQueryUpsertManyIntoPhotos,
	driveItemsQueryUpdateForRecents
} from "@/features/drive/queries/useDriveItems.query"
import { rejoinFavorites } from "@/features/drive/driveListingPatches"
import { markDirectorySizesStale } from "@/features/drive/queries/useDirectorySize.query"
import { applyDriveRemovals, type DriveRemoval } from "@/features/drive/driveRemovals"
import events from "@/lib/events"
import logger from "@/lib/logger"

export const SOCKET_CREATE_FLUSH_MS = 250
// Photos can hold the whole library, and a backlog of uploads finishes a few files per second: a shorter window would
// hold one of them.
export const PHOTOS_RECENTS_FLUSH_MS = 1000

type PendingCreate = {
	item: DriveItem
	// A brand-new file (not a restore) also belongs in Recents.
	recent: boolean
	// Its parent's listing holds it as it is.
	listed: boolean
}

function isFavorited(item: DriveItem): boolean {
	return item.type === "file" && item.data.favorited
}

// While a copy runs, a file under a listing nobody has read is not kept in memory: thousands of
// copied files would otherwise sit in the uuid caches until logout. Its first read caches it.
function keepsFilesCached(parentUuid: string): boolean {
	return !copyActivity.isActive() || driveItemsQueryIsReadForNormalParent(parentUuid)
}

// Collects created items per parent and applies them in one write per parent per window. A copy or a
// remote bulk upload echoes one create event per item; applied one by one, each rewrote (and notified,
// and queued for persisting) the whole parent listing, Photos and Recents — O(k·n) for k creates into
// a listing of n. Photos and Recents have a longer window of their own. Pending items live at most that
// long; every other drive event flushes them first so a remove, move or trash never lands before the
// create it follows.
//
// Removals are batched the same way, in the same order: a bulk trash or delete here, whose socket events
// arrive one by one before the bulk reply, or one on another device. The first applies at once and opens a
// window for those that follow. Creates and removals are never queued together: each flushes the other.
//
// A file uploaded here waits only for Photos and Recents, and its own socket echo, which can come well before the
// upload's result, merges with it: the upload's caller has written the parent's listing.
export class SocketCreateBatcher {
	private pending = new Map<string, Map<string, PendingCreate>>()
	private removals: DriveRemoval[] = []
	// The files of the last Photos and Recents write, whose echo or upload result may still come.
	private written: ReadonlyMap<string, DriveItem> = new Map()
	// Ends the window of the parents' listings, or of removals.
	private timer: ReturnType<typeof setTimeout> | null = null
	private photosRecentsTimer: ReturnType<typeof setTimeout> | null = null
	// Set by discard, never cleared: logout ends in a JS reload.
	private closed = false

	public enqueue({ parentUuid, item, recent }: { parentUuid: string; item: DriveItem; recent: boolean }): void {
		if (this.closed) {
			return
		}

		const byUuid = this.queueFor(parentUuid)
		const uuid = item.data.uuid
		// The echo of an upload tells the listing nothing new, but for a favourite: a new version keeps the flag of the
		// file it replaces, which the upload's result never carries.
		const listed = (byUuid.get(uuid)?.listed ?? this.written.has(uuid)) && !isFavorited(item)

		if (listed && keepsFilesCached(parentUuid)) {
			cache.cacheDriveItem(item)
		}

		// A re-delivered create replaces the queued one.
		this.queue(byUuid, {
			item,
			recent,
			listed
		})
	}

	// A file uploaded here, once its caller has cached it and written it into the parent's listing.
	public enqueueUpload({ parentUuid, item: uploaded }: { parentUuid: string; item: DriveItem }): void {
		if (this.closed) {
			return
		}

		const byUuid = this.queueFor(parentUuid)
		const uuid = uploaded.data.uuid
		// An echo that came first is the better row.
		const item = byUuid.get(uuid)?.item ?? this.written.get(uuid) ?? uploaded

		this.queue(byUuid, {
			item,
			recent: true,
			listed: !isFavorited(item)
		})
	}

	private queueFor(parentUuid: string): Map<string, PendingCreate> {
		if (this.removals.length > 0) {
			this.flushNow()
		}

		let byUuid = this.pending.get(parentUuid)

		if (!byUuid) {
			byUuid = new Map()

			this.pending.set(parentUuid, byUuid)
		}

		return byUuid
	}

	private queue(byUuid: Map<string, PendingCreate>, create: PendingCreate): void {
		byUuid.set(create.item.data.uuid, create)

		if (!create.listed) {
			this.openWindow()
		}

		if (create.item.type !== "directory" && !this.photosRecentsTimer) {
			this.photosRecentsTimer = setTimeout(() => {
				this.flushNow()
			}, PHOTOS_RECENTS_FLUSH_MS)
		}
	}

	// What reads the caches for the removed item, or cleans up after it, runs once creates are flushed.
	public remove(removal: DriveRemoval): void {
		if (this.closed) {
			return
		}

		this.flushCreates()

		if (this.timer) {
			this.removals.push(removal)

			return
		}

		this.applyRemovals([removal])
		this.openWindow()
	}

	public flushCreates(): void {
		if (this.pending.size > 0) {
			this.flushNow()
		}
	}

	private openWindow(): void {
		if (this.timer) {
			return
		}

		this.timer = setTimeout(() => {
			this.timer = null

			if (this.removals.length === 0) {
				this.writeParents()

				return
			}

			this.flushNow()
			// More of a run of removals may follow: they wait for the next window's end.
			this.openWindow()
		}, SOCKET_CREATE_FLUSH_MS)
	}

	private clearTimers(): void {
		if (this.timer) {
			clearTimeout(this.timer)

			this.timer = null
		}

		if (this.photosRecentsTimer) {
			clearTimeout(this.photosRecentsTimer)

			this.photosRecentsTimer = null
		}
	}

	public flushNow(): void {
		this.clearTimers()

		if (this.closed) {
			return
		}

		if (this.removals.length > 0) {
			const removals = this.removals

			this.removals = []

			this.applyRemovals(removals)
		}

		if (this.pending.size === 0) {
			return
		}

		this.writeParents()
		this.writePhotosAndRecents()
	}

	// Logout: what is queued belongs to the ended session and must not be written after its caches are
	// wiped. Nothing is taken after it either; events already queued for JS, or a copy's late create,
	// can still arrive.
	public discard(): void {
		this.closed = true

		this.clearTimers()

		this.pending = new Map()
		this.removals = []
		this.written = new Map()
	}

	private applyRemovals(removals: DriveRemoval[]): void {
		try {
			applyDriveRemovals(removals)
		} catch (e) {
			logger.error("drive-socket", "applying batched removals failed", { error: e })
		}
	}

	// The listings a queued item is missing from but for Photos and Recents, which its files stay queued for.
	private writeParents(): void {
		const files: DriveItem[] = []
		let created = false

		try {
			for (const [parentUuid, byUuid] of this.pending) {
				const items: DriveItem[] = []
				const cacheFiles = keepsFilesCached(parentUuid)

				for (const [uuid, create] of byUuid) {
					if (create.listed) {
						continue
					}

					const { item } = create

					create.listed = true
					items.push(item)

					if (item.type === "directory") {
						byUuid.delete(uuid)
						cache.cacheDriveItem(item)

						continue
					}

					if (cacheFiles) {
						cache.cacheDriveItem(item)
					}

					files.push(item)
				}

				if (byUuid.size === 0) {
					this.pending.delete(parentUuid)
				}

				if (items.length > 0) {
					created = true

					driveItemsQueryUpsertManyForNormalParent({
						parentUuid,
						items
					})
				}
			}

			rejoinFavorites(files)

			// An upload has done so itself.
			if (created) {
				markDirectorySizesStale()
			}
		} catch (e) {
			logger.error("drive-socket", "applying batched creates failed", { error: e })
		}
	}

	private writePhotosAndRecents(): void {
		const photos: { parentUuid: string; item: DriveItem }[] = []
		const recents: DriveItem[] = []
		const written = new Map<string, DriveItem>()

		for (const [parentUuid, byUuid] of this.pending) {
			for (const [uuid, { item, recent }] of byUuid) {
				written.set(uuid, item)
				photos.push({
					parentUuid,
					item
				})

				if (recent) {
					recents.push(item)
				}
			}
		}

		this.pending = new Map()
		this.written = written

		if (photos.length === 0) {
			return
		}

		try {
			driveItemsQueryUpsertManyIntoPhotos(photos)

			if (recents.length > 0) {
				const uuids = new Set(recents.map(item => item.data.uuid))

				driveItemsQueryUpdateForRecents({
					updater: prev => [...prev.filter(item => !uuids.has(item.data.uuid)), ...recents]
				})
			}
		} catch (e) {
			logger.error("drive-socket", "applying batched creates to Photos and Recents failed", { error: e })
		}
	}
}

const socketCreateBatcher = new SocketCreateBatcher()

// What a bulk run removed is gone from the listings before its overlay is.
events.subscribe("bulkActionSettled", () => {
	socketCreateBatcher.flushNow()
})

export default socketCreateBatcher
