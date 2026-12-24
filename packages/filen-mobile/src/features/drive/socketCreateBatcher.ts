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

type PendingCreate = {
	item: DriveItem
	// A brand-new file (not a restore) also belongs in Recents.
	recent: boolean
}

// Collects created items per parent and applies them in one write per parent per window. A copy or a
// remote bulk upload echoes one create event per item; applied one by one, each rewrote (and notified,
// and queued for persisting) the whole parent listing, Photos and Recents — O(k·n) for k creates into
// a listing of n. Pending items live at most one window; every other drive event flushes them first so
// a remove, move or trash never lands before the create it follows.
//
// Removals are batched the same way, in the same order: a bulk trash or delete here, whose socket events
// arrive one by one before the bulk reply, or one on another device. The first applies at once and opens a
// window for those that follow. Creates and removals are never queued together: each flushes the other.
export class SocketCreateBatcher {
	private pending = new Map<string, Map<string, PendingCreate>>()
	private removals: DriveRemoval[] = []
	private timer: ReturnType<typeof setTimeout> | null = null
	// Set by discard, never cleared: logout ends in a JS reload.
	private closed = false

	public enqueue({ parentUuid, item, recent }: { parentUuid: string; item: DriveItem; recent: boolean }): void {
		if (this.closed) {
			return
		}

		if (this.removals.length > 0) {
			this.flushNow()
		}

		let byUuid = this.pending.get(parentUuid)

		if (!byUuid) {
			byUuid = new Map()

			this.pending.set(parentUuid, byUuid)
		}

		// A re-delivered create replaces the queued one.
		byUuid.set(item.data.uuid, {
			item,
			recent
		})

		this.openWindow()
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
		this.timer ??= setTimeout(() => {
			const removing = this.removals.length > 0

			this.flushNow()

			// More of a run of removals may follow: they wait for the next window's end.
			if (removing) {
				this.openWindow()
			}
		}, SOCKET_CREATE_FLUSH_MS)
	}

	public flushNow(): void {
		if (this.timer) {
			clearTimeout(this.timer)

			this.timer = null
		}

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

		const pending = this.pending

		this.pending = new Map()

		try {
			this.apply(pending)
		} catch (e) {
			logger.error("drive-socket", "applying batched creates failed", { error: e })
		}
	}

	// Logout: what is queued belongs to the ended session and must not be written after its caches are
	// wiped. Nothing is taken after it either; events already queued for JS, or a copy's late create,
	// can still arrive.
	public discard(): void {
		this.closed = true

		if (this.timer) {
			clearTimeout(this.timer)

			this.timer = null
		}

		this.pending = new Map()
		this.removals = []
	}

	private applyRemovals(removals: DriveRemoval[]): void {
		try {
			applyDriveRemovals(removals)
		} catch (e) {
			logger.error("drive-socket", "applying batched removals failed", { error: e })
		}
	}

	private apply(pending: Map<string, Map<string, PendingCreate>>): void {
		const copying = copyActivity.isActive()
		const photos: { parentUuid: string; item: DriveItem }[] = []
		const recents: DriveItem[] = []
		const files: DriveItem[] = []

		for (const [parentUuid, byUuid] of pending) {
			const items: DriveItem[] = []
			// While a copy runs, a file under a listing nobody has read is not kept in memory: thousands of
			// copied files would otherwise sit in the uuid caches until logout. Its first read caches it.
			const cacheFiles = !copying || driveItemsQueryIsReadForNormalParent(parentUuid)

			for (const { item, recent } of byUuid.values()) {
				items.push(item)

				if (item.type === "directory") {
					cache.cacheDriveItem(item)

					continue
				}

				if (cacheFiles) {
					cache.cacheDriveItem(item)
				}

				files.push(item)
				photos.push({
					parentUuid,
					item
				})

				if (recent) {
					recents.push(item)
				}
			}

			driveItemsQueryUpsertManyForNormalParent({
				parentUuid,
				items
			})
		}

		driveItemsQueryUpsertManyIntoPhotos(photos)

		if (recents.length > 0) {
			const uuids = new Set(recents.map(item => item.data.uuid))

			driveItemsQueryUpdateForRecents({
				updater: prev => [...prev.filter(item => !uuids.has(item.data.uuid)), ...recents]
			})
		}

		rejoinFavorites(files)
		markDirectorySizesStale()
	}
}

const socketCreateBatcher = new SocketCreateBatcher()

// What a bulk run removed is gone from the listings before its overlay is.
events.subscribe("bulkActionSettled", () => {
	socketCreateBatcher.flushNow()
})

export default socketCreateBatcher
