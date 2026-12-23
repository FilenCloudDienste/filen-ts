import { type SharingRole } from "@filen/sdk-rs"
import { type BlockedUsers, type ShareIdentity, isBlocked, shareIdentityFromRole } from "@filen/shared"
import { type DriveItem } from "@/types"
import cache from "@/lib/cache"

// Resolves the OTHER party's identity for a shared item (in the sharedIn context this is the
// sharer). Returns null when the item isn't a shared item or the sharer can't be determined. The
// dual-surface unwrap itself (uniffi `.inner` vs wasm `.Sharer`/`.Receiver`) lives in
// shareIdentityFromRole (@filen/shared).
export function getSharerIdentity(item: DriveItem): ShareIdentity | null {
	let role: SharingRole | undefined

	switch (item.type) {
		case "sharedRootFile":
		case "sharedFile":
		case "sharedRootDirectory": {
			role = item.data.sharingRole

			break
		}

		case "sharedDirectory": {
			role = item.data.sharingRole ?? cache.directoryUuidToAnySharedDirWithContext.get(item.data.uuid)?.shareInfo

			break
		}

		default: {
			return null
		}
	}

	return shareIdentityFromRole(role)
}

// A listing row's identity: the shared roots list an item once per counterpart, and each row unshares only its own, so
// their rows are told apart by the counterpart too. Every other row is its uuid.
export function driveRowKey(item: DriveItem): string {
	if (item.type !== "sharedRootFile" && item.type !== "sharedRootDirectory") {
		return item.data.uuid
	}

	const counterpart = getSharerIdentity(item)

	return counterpart === null ? item.data.uuid : `${item.data.uuid}:${counterpart.userId}`
}

// The single "hidden from this user" rule for shared-in items: the list filter and the
// stale-selection purge must agree, or a selected item could be one the list hides.
export function isSharerBlocked(item: DriveItem, blocked: BlockedUsers): boolean {
	const sharer = getSharerIdentity(item)

	return sharer !== null && isBlocked(sharer, blocked)
}
