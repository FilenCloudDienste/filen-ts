import type { DriveItem } from "@/types"
import { type OfflineParent, type OfflineUuidParent } from "@/features/offline/offlineHelpers"
import { resolveOfflineParent } from "@/features/offline/resolveOfflineParent"
import offline from "@/features/offline/offline"
import { appendOfflineSyncErrors } from "@/features/offline/store/useOffline.store"
import transfers from "@/features/transfers/transfers"
import { isFileItem } from "@/features/drive/driveSelectors"

export async function storeItemOffline({
	item,
	parent: knownParent
}: {
	item: DriveItem
	parent: OfflineParent | OfflineUuidParent
}): Promise<void> {
	// Before the first await: a bulk run starts all its stores at once, most of which then queue for a turn. Not the
	// foreground signal, which would drop that queue as soon as the app is left.
	const signal = transfers.cancelAllSignal()
	const parent = await resolveOfflineParent(knownParent)

	if (isFileItem(item)) {
		await offline.storeFile({ file: item, parent, signal })

		return
	}

	// Degraded warnings (e.g. a remote file whose content is shorter than its metadata claims) mean
	// the store COMMITTED — surface them via the offline error badge/list, since sync passes won't
	// re-warn for an already-recorded observation.
	appendOfflineSyncErrors((await offline.storeDirectory({ directory: item, parent, signal })).filter(error => error.degraded === true))
}
