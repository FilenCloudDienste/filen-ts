import { useEffect } from "react"
import { useQuery, type QueryKey } from "@tanstack/react-query"
import { type DriveItem } from "@/features/drive/lib/item"
import { cachedOwnChain } from "@/features/drive/lib/ownAncestry"
import {
	cachedDirectoryName,
	cachedTreeDirectory,
	DRIVE_LISTING_KEY_PREFIX,
	driveListingQueryKey,
	isDriveListingCurrent
} from "@/features/drive/queries/drive"
import { queryClient } from "@/queries/client"
import { driveRootUuidGet } from "@/queries/driveRoot"
import { invalidateCached } from "@/queries/patch"
import { noDiskPersister } from "@/queries/persist"

export interface CachedAncestor {
	uuid: string
	name: string
}

// `current` when every listing behind the chain is: any other (restored from disk, left stale by a socket drop) may
// predate a rename or a move. An answer of the server's from `readAt` on is then the newer one.
export interface CachedAncestors {
	chain: readonly CachedAncestor[]
	current: boolean
	readAt: number
}

// The directory's chain from the drive root, itself last, as the cached listings record it: empty for the root itself,
// null when a link or a name is missing.
function cachedAncestors(uuid: string): CachedAncestors | null {
	if (uuid === driveRootUuidGet()) {
		return { chain: [], current: true, readAt: Infinity }
	}

	const chain: CachedAncestor[] = []
	let current = true
	let readAt = Infinity
	let parent: string | null = null

	for (const link of cachedOwnChain(uuid)) {
		// The parent's own row, not a flat listing's, which may be older. A nested Shared by me listing may be all
		// that holds the link, and never counts as current.
		const row = cachedTreeDirectory(parent, link)
		const name = row === undefined ? cachedDirectoryName(link) : row.data.decryptedMeta?.name

		if (name === undefined) {
			return null
		}

		const listing = { variant: "drive", uuid: parent } as const

		chain.push({ uuid: link, name })
		current &&= row !== undefined && isDriveListingCurrent(parent)
		readAt = Math.min(readAt, row === undefined ? 0 : (queryClient.getQueryState(driveListingQueryKey(listing))?.dataUpdatedAt ?? 0))
		parent = link
	}

	// An empty chain means a missing link: the root answered above.
	return chain.length === 0 ? null : { chain, current, readAt }
}

// A listing's dataUpdatedAt moves with every patch, so it only stands for its read time the first time the chain is
// resolved. After that an outdated chain is as old as the last current one, or as the outdated one before it, and
// never newer than an answer asked for while there was none.
function resolveAncestors(parent: string): CachedAncestors | null {
	const previous = queryClient.getQueryData<CachedAncestors | null>(cachedAncestorsQueryKey(parent))
	const resolved = cachedAncestors(parent)

	if (resolved === null || resolved.current || previous === undefined) {
		return resolved
	}

	return { ...resolved, readAt: previous === null ? 0 : previous.current ? Date.now() : previous.readAt }
}

// An owned item's ancestors, root first, without a request (getItemPath takes a write lock on the backend and reads
// every ancestor): null when the cached listings don't hold the whole chain, or for an item with no parent of the
// user's own; undefined while that is being found out. One entry serves every item of a directory. It lives as long as
// something shows it, and every listing written or marked stale meanwhile resolves it again, so it follows a rename
// or a move.
export function useCachedAncestors(item: DriveItem, enabled: boolean): CachedAncestors | null | undefined {
	const owned = item.type === "directory" || item.type === "file"
	const active = enabled && owned
	const parent = item.data.parent
	const query = useQuery({
		queryKey: cachedAncestorsQueryKey(parent),
		queryFn: () => resolveAncestors(parent),
		enabled: active,
		networkMode: "always",
		persister: noDiskPersister,
		staleTime: Infinity,
		gcTime: 0
	})

	useEffect(() => {
		if (!active) {
			return
		}

		let timer: ReturnType<typeof setTimeout> | undefined

		// One pass per burst: a move leaves one listing and joins another. A pass still due on unmount runs, since the
		// next item of the directory may have taken the entry over.
		return queryClient.getQueryCache().subscribe(event => {
			if (event.type !== "updated" || (event.action.type !== "success" && event.action.type !== "invalidate")) {
				return
			}

			const [domain, entity] = event.query.queryKey as QueryKey

			if (domain !== DRIVE_LISTING_KEY_PREFIX[0] || entity !== DRIVE_LISTING_KEY_PREFIX[1]) {
				return
			}

			timer ??= setTimeout(() => {
				timer = undefined
				invalidateCached(cachedAncestorsQueryKey(parent))
			}, 0)
		})
	}, [active, parent])

	return owned ? query.data : null
}

function cachedAncestorsQueryKey(parent: string) {
	return ["drive", "cachedAncestors", parent] as const
}
