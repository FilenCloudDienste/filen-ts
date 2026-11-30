import { type QueryClient, queryOptions } from "@tanstack/react-query"
import {
	DESKTOP_OFFLINE_SEARCH_MAX,
	type DesktopOffline,
	type DesktopOfflineResult,
	type DesktopOfflineSearchWithin,
	OFFLINE_QUERY_MAX
} from "@filen/shared/desktop"
import { desktopBridge } from "@/lib/desktop"
import { ErrorWithDTO } from "@/lib/sdk/errors"
import { noDiskPersister } from "@/queries/persist"
import { errorDtoOf } from "@/features/transfers/lib/nativeTransfers.logic"
import { onOfflineChanged } from "@/features/offline/lib/offlineStore"

// The desktop app's offline store, read locally: every query here runs offline and never goes on disk, as the store
// itself is the copy. Nothing goes stale on its own; the store's events invalidate them (installOfflineQueryInvalidation).

// The most entries one search shows.
const OFFLINE_SEARCH_LIMIT = 200
// While the store syncs, its rows are re-read at most this often.
const SYNCING_INVALIDATE_MS = 1000
// A directory level or a search term left behind is dropped this soon: reading it again is a local call.
const TRANSIENT_GC_MS = 60_000

async function read<T>(call: (offline: DesktopOffline) => Promise<DesktopOfflineResult<T>>): Promise<T> {
	const offline = desktopBridge()?.offline

	if (offline === undefined) {
		throw new Error("no offline store in a browser")
	}

	const result = await call(offline)

	if (!result.ok) {
		throw new ErrorWithDTO(errorDtoOf(result.error))
	}

	return result.value
}

// Each query also sets `persister: noDiskPersister` itself: spread from here, its generic loses the query's data type.
const LOCAL = {
	networkMode: "always",
	retry: false,
	staleTime: Infinity
} as const

// The marked items, held for the session (the sidebar and the rows read them).
export function offlineItemsQueryOptions() {
	return queryOptions({
		...LOCAL,
		queryKey: ["offline", "items"] as const,
		queryFn: () => read(offline => offline.items()),
		persister: noDiskPersister
	})
}

// A stored directory's children; null when the store holds no such directory.
export function offlineDirectoryQueryOptions(uuid: string) {
	return queryOptions({
		...LOCAL,
		gcTime: TRANSIENT_GC_MS,
		queryKey: ["offline", "directory", uuid] as const,
		queryFn: () => read(offline => offline.listDirectory(uuid)),
		persister: noDiskPersister
	})
}

// Stored entries whose name holds `query` (a non-empty one; the host takes at most OFFLINE_QUERY_MAX of it), only those
// below `within` when given (the host scopes before its limit). `excluded`: how many of them the caller leaves out (the
// SDK's own hits), asked for on top so they do not use up the limit.
export function offlineSearchQueryOptions(query: string, within: DesktopOfflineSearchWithin | null, excluded = 0) {
	const clamped = query.slice(0, OFFLINE_QUERY_MAX)
	const limit = Math.min(OFFLINE_SEARCH_LIMIT + excluded, DESKTOP_OFFLINE_SEARCH_MAX)

	return queryOptions({
		...LOCAL,
		gcTime: TRANSIENT_GC_MS,
		queryKey: ["offline", "search", clamped, within?.root ?? null, within?.path ?? null, limit] as const,
		queryFn: () => read(offline => offline.search(clamped, limit, within)),
		persister: noDiskPersister
	})
}

// Re-reads the offline queries whenever the store's rows changed: at once for a snapshot or while the store is idle,
// at most once a second while it syncs (a first download changes rows on every event round). Returns the uninstall.
export function installOfflineQueryInvalidation(client: QueryClient): () => void {
	let timer: ReturnType<typeof setTimeout> | null = null
	let lastAt = -Infinity

	function invalidate(): void {
		if (timer !== null) {
			clearTimeout(timer)
			timer = null
		}

		lastAt = Date.now()
		void client.invalidateQueries({ queryKey: ["offline"] })
	}

	const unsubscribe = onOfflineChanged(event => {
		if (event.t === "snapshot" || (event.rows && !event.status.syncing)) {
			invalidate()

			return
		}

		if (!event.rows || timer !== null) {
			return
		}

		const wait = lastAt + SYNCING_INVALIDATE_MS - Date.now()

		if (wait <= 0) {
			invalidate()
		} else {
			timer = setTimeout(invalidate, wait)
		}
	})

	return () => {
		unsubscribe()

		if (timer !== null) {
			clearTimeout(timer)
		}
	}
}
