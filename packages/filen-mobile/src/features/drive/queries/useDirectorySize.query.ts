import { useQuery, type QueryCache, type UseQueryOptions, type UseQueryResult } from "@tanstack/react-query"
import { queryClient } from "@/queries/client"
import { queryReadCoversSocketGap } from "@/queries/socketSession"
import useSocketStore from "@/stores/useSocket.store"
import { markAccountStale } from "@/queries/useAccount.query"
import { noteDriveContentChanged } from "@/lib/driveChanges"
import auth from "@/lib/auth"
import { sortParams } from "@filen/shared"
import cache from "@/lib/cache"
import {
	AnyDirWithContext_Tags,
	AnyDirWithContext,
	AnyNormalDir,
	AnyNormalDir_Tags,
	ParentUuid,
	AnyLinkedDirWithContext,
	AnySharedDir,
	AnySharedDirWithContext
} from "@filen/sdk-rs"
import offline from "@/features/offline/offline"
import { isDirectoryItem } from "@/features/drive/driveSelectors"
import { type DriveItem } from "@/types"
import { toSignalOpts } from "@/lib/signals"
import { serialize } from "@/lib/serializer"

export const BASE_QUERY_KEY = "useDirectorySizeQuery"

// TODO: Change with API v4
// The server caches directory sizes for 15-60 min, so reading one again sooner returns the same value.
export const DIRECTORY_SIZE_SERVER_CACHE_MS = 15 * 60 * 1000 // 15 minutes

/**
 * Thrown when the directory whose size is requested can't be resolved — neither the
 * by-value item nor the (session-scoped) uuid cache yields a context to size. Surfacing
 * this (instead of resolving to a silent `{ size: 0 }`) lands the query in `isError`, so
 * TanStack keeps any prior/restored size rendering (stale-while-error) rather than a wrong
 * zero that would also overwrite the persisted real size with a fresh timestamp.
 */
export class DirectorySizeUnresolvedError extends Error {
	public constructor(uuid: string) {
		super(`Directory size unresolved: ${uuid}`)

		this.name = "DirectorySizeUnresolvedError"
	}
}

export type UseDirectorySizeQueryParams = {
	uuid: string
	type: "offline" | "trash" | "sharedIn" | "sharedOut" | "normal" | "linked"
	// Optional by-value item, preferred over the cache lookup so a screen that already holds a valid
	// item resolves even when the session-scoped uuid cache never observed this directory. NEVER part
	// of the query key (see directorySizeQueryKey) so one uuid+type shares a single cache entry
	// regardless of resolution source.
	item?: DriveItem
}

export async function fetchData(
	params: UseDirectorySizeQueryParams & {
		signal?: AbortSignal
	}
): Promise<{
	size: number
	files: number
	dirs: number
}> {
	// Offline sizes resolve fully from the local index — short-circuit before the SDK-context
	// wrapper machinery, which the offline store carries no AnyDirWithContext for. Prefer the
	// by-value item; a missing / non-directory item is unresolvable (throw, never a wrong zero).
	if (params.type === "offline") {
		const item = params.item ?? cache.uuidToAnyDriveItem.get(params.uuid)

		if (item && isDirectoryItem(item)) {
			return await offline.itemSize(item)
		}

		throw new DirectorySizeUnresolvedError(params.uuid)
	}

	let anyDirWithContext = (() => {
		switch (params.type) {
			case "normal":
			case "trash": {
				// Prefer the by-value item — a directory the caller holds resolves even when the
				// session-scoped normal-dir cache never observed it.
				if (params.item && params.item.type === "directory") {
					return new AnyDirWithContext.Normal(new AnyNormalDir.Dir(params.item.data))
				}

				const fromCache = cache.directoryUuidToAnyNormalDir.get(params.uuid)

				if (fromCache) {
					return new AnyDirWithContext.Normal(fromCache)
				}

				return null
			}

			case "sharedIn":
			case "sharedOut": {
				// The listing stamps the share role onto every child, so a by-value shared item
				// carries the context needed to build the wrapper. A shared subdirectory whose role
				// didn't survive onto the item falls through to the cache.
				if (params.item) {
					if (params.item.type === "sharedRootDirectory") {
						return new AnyDirWithContext.Shared(
							AnySharedDirWithContext.new({
								dir: new AnySharedDir.Root(params.item.data),
								shareInfo: params.item.data.sharingRole
							})
						)
					}

					if (params.item.type === "sharedDirectory" && params.item.data.sharingRole) {
						return new AnyDirWithContext.Shared(
							AnySharedDirWithContext.new({
								dir: new AnySharedDir.Dir(params.item.data),
								shareInfo: params.item.data.sharingRole
							})
						)
					}
				}

				const fromCache = cache.directoryUuidToAnySharedDirWithContext.get(params.uuid)

				if (fromCache) {
					return new AnyDirWithContext.Shared(fromCache)
				}

				return null
			}

			case "linked": {
				// No by-value derivation: the parent link's meta isn't carried on the item.
				const fromCache = cache.directoryUuidToAnyLinkedDirWithMeta.get(params.uuid)

				if (fromCache) {
					return new AnyDirWithContext.Linked(
						AnyLinkedDirWithContext.new({
							dir: fromCache.dir,
							link: fromCache.meta
						})
					)
				}

				return null
			}
		}
	})()

	// An unresolved context must land the query in isError (prior/restored sizes keep rendering)
	// rather than resolve to a wrong zero that would overwrite a persisted real size.
	if (!anyDirWithContext) {
		throw new DirectorySizeUnresolvedError(params.uuid)
	}

	// Hack so we can get the size of items in the trash, pretty ugly but it works for now
	if (
		params.type === "trash" &&
		anyDirWithContext.tag === AnyDirWithContext_Tags.Normal &&
		anyDirWithContext.inner[0].tag === AnyNormalDir_Tags.Dir
	) {
		anyDirWithContext = new AnyDirWithContext.Normal(
			new AnyNormalDir.Dir({
				...anyDirWithContext.inner[0].inner[0],
				// SDK 0.4.35: ParentUuid.Trash carries the item's original parent; the nil
				// uuid is the documented placeholder for a transient list-trash request
				// target (every string/wire encoding renders it as "trash" regardless).
				parent: new ParentUuid.Trash("00000000-0000-0000-0000-000000000000")
			})
		)
	}

	const { authedSdkClient } = await auth.getSdkClients()
	const { size, files, dirs } = await authedSdkClient.getDirSize(
		anyDirWithContext,
		toSignalOpts(params?.signal)
	)

	return {
		size: Number(size),
		files: Number(files),
		dirs: Number(dirs)
	}
}

// Stable query key: identity (uuid + type) only, with the optional by-value item stripped so its
// object identity can't destabilize the key and both resolution sources for one uuid+type share a
// single cache entry. Fed through sortParams by every key builder below.
export function directorySizeQueryKey(params: UseDirectorySizeQueryParams): {
	uuid: string
	type: UseDirectorySizeQueryParams["type"]
} {
	return {
		uuid: params.uuid,
		type: params.type
	}
}

// Key + fn + freshness in one place so useQuery (rows) and prefetchQuery (size sort) can never
// drift apart — a prefetch with a mismatched key would fetch twice and read nothing back. The item
// rides along into fetchData but is stripped from the key by directorySizeQueryKey.
export function directorySizeQueryOptions(params: UseDirectorySizeQueryParams): {
	queryKey: [string, ReturnType<typeof directorySizeQueryKey>]
	queryFn: (context: { signal?: AbortSignal }) => ReturnType<typeof fetchData>
	staleTime: number
} {
	return {
		staleTime: DIRECTORY_SIZE_SERVER_CACHE_MS,
		queryKey: [BASE_QUERY_KEY, sortParams(directorySizeQueryKey(params))],
		queryFn: ({ signal }) =>
			fetchData({
				...params,
				signal
			})
	}
}

// The cache hash of a size query's key, for direct QueryCache.get lookups. The app's global
// queryKeyHashFn serializes the key (see getCachedQuery), so this equals the hash getQueryData computes.
export function directorySizeQueryHash(uuid: string, type: UseDirectorySizeQueryParams["type"]): string {
	return serialize(directorySizeQueryOptions({ uuid, type }).queryKey)
}

// Types whose size only changes through the user's own drive. Changes inside a shared-in or public-link
// directory reach no socket, and offline sizes are a free local read, so those keep refetching on every mount.
const SOCKET_COVERED_TYPES = new Set<UseDirectorySizeQueryParams["type"]>(["normal", "trash", "sharedOut"])

// Whether an offline size query may have left the invalidated state since the last mark scanned the cache.
// Until one does, a mark has nothing to change, so a burst of drive events (a remote mass delete, a bulk
// action and its echoes) scans the whole cache once, not once per event.
let offlineSizesMaybeFresh = true
let watchedQueryCache: QueryCache | null = null

function watchOfflineSizeFreshness(): void {
	const queryCache = queryClient.getQueryCache()

	if (queryCache === watchedQueryCache) {
		return
	}

	watchedQueryCache = queryCache
	offlineSizesMaybeFresh = true

	queryCache.subscribe(event => {
		if (
			!offlineSizesMaybeFresh &&
			(event.type === "added" || event.type === "updated") &&
			event.query.queryKey[0] === BASE_QUERY_KEY &&
			(event.query.queryKey[1] as { type?: unknown } | undefined)?.type === "offline" &&
			!event.query.state.isInvalidated
		) {
			offlineSizesMaybeFresh = true
		}
	})
}

// For every size-changing drive event and local write. Only offline sizes, a free local read, are marked:
// the server answers the others from its own cache, so their staleTime alone decides when they are read
// again. No refetch: mounted rows keep what they show. The account's storage figures (and anything else read
// off drive content) move with the same writes.
export function markDirectorySizesStale(): void {
	watchOfflineSizeFreshness()

	if (offlineSizesMaybeFresh) {
		offlineSizesMaybeFresh = false

		void queryClient.invalidateQueries({
			queryKey: [BASE_QUERY_KEY, { type: "offline" }],
			refetchType: "none"
		})
	}

	markAccountStale()
	noteDriveContentChanged()
}

// What a caller without a directory observes: one shared, never-fetched entry, rather than a disabled query
// per uuid kept for the cache's whole gcTime. Real uuids are never empty, so it cannot collide.
const INERT_PARAMS: UseDirectorySizeQueryParams = {
	uuid: "",
	type: "normal"
}

// Pass null for a non-directory. The observer stays mounted either way, so a recycled list cell that turns
// into a directory changes key like any other rather than mounting afresh.
export function useDirectorySizeQuery(
	params: UseDirectorySizeQueryParams | null,
	options?: Omit<UseQueryOptions, "queryKey" | "queryFn">
): UseQueryResult<Awaited<ReturnType<typeof fetchData>>, Error> {
	const queryParams = params ?? INERT_PARAMS
	const query = useQuery({
		...options,
		...directorySizeQueryOptions(queryParams),
		...(params ? {} : { enabled: false }),
		// Let the staleTime decide only for a value read since the socket connected, or shortly before it did
		// (queryReadCoversSocketGap): a persisted row, or a read from before a disconnect, is read again. A socket
		// event during the read doesn't matter, as the server's cached answer would not carry it either.
		refetchOnMount: q =>
			SOCKET_COVERED_TYPES.has(queryParams.type) && useSocketStore.getState().state === "connected" && queryReadCoversSocketGap(q)
				? true
				: "always"
	})

	return query as UseQueryResult<Awaited<ReturnType<typeof fetchData>>, Error>
}

export default useDirectorySizeQuery
