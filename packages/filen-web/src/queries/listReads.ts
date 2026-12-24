import { hashKey, type Query, type QueryKey } from "@tanstack/react-query"
import { queryClient } from "@/queries/client"
import { cachedQueriesWithPrefix } from "@/queries/patch"
import { removeQueriesAndPersisted } from "@/queries/persist"

// Calls `landed` each time a fetch of `queryKey` has written its result into the cache: not for a patch (setQueryData
// is a manual write), nor for a fetch that was cancelled, whose queryFn still runs to its end.
export function onReadLanded(queryKey: QueryKey, landed: () => void): void {
	const queryHash = hashKey(queryKey)

	queryClient.getQueryCache().subscribe(event => {
		if (
			event.type === "updated" &&
			event.action.type === "success" &&
			event.action.manual !== true &&
			event.query.queryHash === queryHash
		) {
			landed()
		}
	})
}

// Drops, from memory and disk, the decrypted text of items a list read no longer holds: no event tells the owner's
// other devices of a deleted note, and none is replayed for what was removed while the app was closed. The boot
// restore puts every persisted row in the cache, so its queries are all there is to check.
// Returns the uuids of what it dropped.
// - An empty list drops nothing: a wrong one would cost every row.
// - Text written since the read began can belong to an item created after the server answered.
export function dropUnlistedContent(
	prefix: readonly [string, string],
	uuidOf: (query: Query) => string | undefined,
	listed: readonly { uuid: string }[],
	readBeganAt: number,
	inUse: (uuid: string, query: Query) => boolean
): string[] {
	if (listed.length === 0) {
		return []
	}

	const contents = cachedQueriesWithPrefix(prefix)

	if (contents.length === 0) {
		return []
	}

	const listedUuids = new Set(listed.map(item => item.uuid))
	const dropped: string[] = []

	for (const query of contents) {
		const uuid = uuidOf(query)

		if (
			uuid === undefined ||
			uuid.length === 0 ||
			listedUuids.has(uuid) ||
			query.state.fetchStatus !== "idle" ||
			query.state.dataUpdatedAt >= readBeganAt ||
			inUse(uuid, query)
		) {
			continue
		}

		removeQueriesAndPersisted(queryClient, query.queryKey)
		dropped.push(uuid)
	}

	return dropped
}
