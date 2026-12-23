import { useQuery, type UseQueryOptions, type UseQueryResult } from "@tanstack/react-query"
import { getCachedQuery, queryClient, queryUpdater, type QueryUpdater } from "@/queries/client"
import { createReadPatches } from "@/queries/readPatches"
import { queryReadSinceSocketReconnect } from "@/queries/socketSession"
import useSocketStore from "@/stores/useSocket.store"
import cache from "@/lib/cache"
import auth from "@/lib/auth"
import events from "@/lib/events"
import logger from "@/lib/logger"
import { toSignalOpts } from "@/lib/signals"

export const BASE_QUERY_KEY = "useDriveItemVersionsQuery"

export type UseDriveItemVersionsQueryParams = {
	uuid: string
}

export async function fetchData(
	params: UseDriveItemVersionsQueryParams & {
		signal?: AbortSignal
	}
) {
	const fromCache = cache.fileUuidToNormalFile.get(params.uuid)

	if (!fromCache) {
		logger.warn("drive", "File versions query: file not in cache, returning empty", { uuid: params.uuid })

		return []
	}

	const { authedSdkClient } = await auth.getSdkClients()

	return await authedSdkClient.listFileVersions(
		fromCache,
		toSignalOpts(params?.signal)
	)
}

const versionsReadPatches = createReadPatches<Awaited<ReturnType<typeof fetchData>>>()

// The read behind every versions query: a version dropped meanwhile stays dropped (see createReadPatches).
async function readVersions(params: Parameters<typeof fetchData>[0]): Promise<Awaited<ReturnType<typeof fetchData>>> {
	return (await versionsReadPatches.read([BASE_QUERY_KEY, { uuid: params.uuid }], () => fetchData(params))).patched
}

export function useDriveItemVersionsQuery(
	params: UseDriveItemVersionsQueryParams,
	options?: Omit<UseQueryOptions, "queryKey" | "queryFn">
): UseQueryResult<Awaited<ReturnType<typeof fetchData>>, Error> {
	const query = useQuery({
		...options,
		queryKey: [BASE_QUERY_KEY, params],
		queryFn: ({ signal }) =>
			readVersions({
				...params,
				signal
			})
	})

	return query as UseQueryResult<Awaited<ReturnType<typeof fetchData>>, Error>
}

export function driveItemVersionsQueryUpdate({
	updater,
	params,
	dataUpdatedAt
}: {
	params: Parameters<typeof fetchData>[0]
} & {
	updater: QueryUpdater<Awaited<ReturnType<typeof fetchData>>>
	dataUpdatedAt?: number
}): void {
	versionsReadPatches.record([BASE_QUERY_KEY, params], updater)

	queryUpdater.set<Awaited<ReturnType<typeof fetchData>>>(
		[BASE_QUERY_KEY, params],
		prev => {
			const currentData = prev ?? ([] satisfies Awaited<ReturnType<typeof fetchData>>)

			return typeof updater === "function" ? updater(currentData) : updater
		},
		dataUpdatedAt
	)
}

// By file: the deletes of a bulk action wait for one read.
const currentReads = new Map<string, Promise<Awaited<ReturnType<typeof fetchData>>>>()

async function readCurrentVersions(params: UseDriveItemVersionsQueryParams): Promise<Awaited<ReturnType<typeof fetchData>>> {
	const queryKey = [BASE_QUERY_KEY, params]
	const query = getCachedQuery<Awaited<ReturnType<typeof fetchData>>>(queryKey)
	const { connectedAt } = useSocketStore.getState()
	const versions = await (query !== undefined && query.state.fetchStatus === "fetching" && !queryReadSinceSocketReconnect(query)
		? // Begun before the reconnect, or while the socket is down: it may predate a restore.
			query.fetch(undefined, { cancelRefetch: true })
		: // Joins one begun since.
			queryClient.fetchQuery({
				queryKey,
				queryFn: ({ signal }) =>
					readVersions({
						...params,
						signal
					}),
				staleTime: 0
			}))

	// Connected during the read: a restore after the read's snapshot and before the connection reached neither.
	return useSocketStore.getState().connectedAt === connectedAt ? versions : readCurrentVersions(params)
}

// The file's versions as of now: the held list when its read began after the socket last reconnected and nothing
// invalidated it, for since then useFileSuperseded drops what is restored elsewhere, else one read of it, and another
// when the socket connects during that one (the screen gets the fresh list too). Rejects when a read fails.
export async function driveItemVersionsQueryReadCurrent(
	params: UseDriveItemVersionsQueryParams
): Promise<Awaited<ReturnType<typeof fetchData>>> {
	const query = getCachedQuery<Awaited<ReturnType<typeof fetchData>>>([BASE_QUERY_KEY, params])

	if (query?.state.data !== undefined && query.state.fetchStatus !== "fetching" && queryReadSinceSocketReconnect(query)) {
		return query.state.data
	}

	const pending = currentReads.get(params.uuid)

	if (pending) {
		return pending
	}

	const read = readCurrentVersions(params)

	currentReads.set(params.uuid, read)

	try {
		return await read
	} finally {
		currentReads.delete(params.uuid)
	}
}

// Reads the list, or without params every list, again now if it is on screen, else on its next mount.
export function driveItemVersionsQueryInvalidate(params?: UseDriveItemVersionsQueryParams): void {
	queryClient
		.invalidateQueries({
			queryKey: params ? [BASE_QUERY_KEY, params] : [BASE_QUERY_KEY],
			exact: params !== undefined
		})
		.catch(err => {
			logger.error("drive", "file versions invalidation failed", { error: err })
		})
}

// A drive event the socket could not read may be a restore: no held list can tell the live file any more.
events.subscribe("driveChangesMissed", () => driveItemVersionsQueryInvalidate())

export default useDriveItemVersionsQuery
