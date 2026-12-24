import { onlineManager } from "@tanstack/react-query"
import { driveItemName, driveKeepBothName, nameCollisionKey, type HeldName as SharedHeldName } from "@filen/shared"
import { queryNow } from "@/queries/queryNow"
import { isDirectoryItem, type DriveItem } from "@/features/drive/lib/item"
import { cachedListing, driveListingQueryOptions, flushListingCreates } from "@/features/drive/queries/drive"
import { claimParent, claimUploadName, claimedUploadNames } from "@/features/drive/lib/uploadClaims"

// Which names a directory holds, for the name conflicts of items written into it (uploads, moves); the conflicts and the
// names the user's choices give them are @filen/shared's driveKeepBoth. A trashed item holds no name (the server only
// checks live ones), as no listing shows one.

export {
	choiceFor,
	findNameConflicts,
	nestedPolicyOf,
	primaryChoice,
	resolveNames,
	type ConflictAnswer,
	type ConflictCandidate,
	type ConflictChoice,
	type ConflictOperation,
	type HeldKind,
	type NameConflict,
	type NestedPolicy,
	type ResolvedName
} from "@filen/shared"

export type HeldName = SharedHeldName<DriveItem>

// By collision key.
export type HeldNames = Map<string, HeldName>

// The names `parentUuid` holds, from its "drive" listing as the cache has it (unfiltered: hidden items hold names too)
// with the creates still queued for it landed: a listing current under the live socket answers without a request, any
// other is read once and kept as the app keeps every listing. Offline or unreadable, the cached rows however old; null
// when none are held, the caller then going on without a check. Claims are not in it: see withClaims.
export async function namesHeldIn(parentUuid: string | null): Promise<HeldNames | null> {
	const parent = claimParent(parentUuid)

	flushListingCreates()

	let items = cachedListing("drive", parent)

	if (onlineManager.isOnline()) {
		try {
			items = await queryNow(driveListingQueryOptions("drive", parent))
		} catch {
			items = cachedListing("drive", parent)
		}
	}

	return items === undefined ? null : heldNamesOf(items)
}

export function heldNamesOf(items: readonly DriveItem[]): HeldNames {
	const held: HeldNames = new Map()

	for (const item of items) {
		held.set(nameCollisionKey(driveItemName(item)), { kind: isDirectoryItem(item) ? "directory" : "file", item })
	}

	return held
}

// `held` with the names uploads of this tab claim in `parentUuid` added. Read in the same synchronous step that claims
// the caller's own names, after every await.
export function withClaims(held: HeldNames, parentUuid: string | null): HeldNames {
	const claimed = claimedUploadNames(parentUuid)

	if (claimed !== undefined) {
		for (const [key, claim] of claimed) {
			if (!held.has(key)) {
				held.set(key, { kind: claim.kind })
			}
		}
	}

	return held
}

// A HEIC file converted on upload is checked under the name its JPEG gets. When it goes up unconverted after all (its
// conversion failed, or a JPEG cannot hold it) it takes this name instead: `name`, its own, when `taken` does not hold
// it, numbered otherwise, and numbered as well when its converted name was (`renamed`).
export function unconvertedName(name: string, renamed: boolean, taken: { has: (key: string) => boolean }): string {
	const own = nameCollisionKey(name)

	return driveKeepBothName({
		name,
		isDirectory: false,
		taken: renamed ? { has: key => key === own || taken.has(key) } : taken
	})
}

// That name in `parentUuid`, free of what `held` and the uploads of this tab hold there by now, and claimed. Settled
// with the converted one, before the conversion says which of the two is used. Added to `held` as well: files of the
// same pick settle their names after the conflict prompt, when this one's upload may have ended and its claim be gone.
export function claimUnconvertedName(
	held: HeldNames | null,
	parentUuid: string | null,
	name: string,
	renamed: boolean
): { name: string; release: () => void } {
	const claimed = claimedUploadNames(parentUuid)
	const free = unconvertedName(name, renamed, { has: key => held?.has(key) === true || claimed?.has(key) === true })

	held?.set(nameCollisionKey(free), { kind: "file" })

	return { name: free, release: claimUploadName(parentUuid, free, "file") }
}
