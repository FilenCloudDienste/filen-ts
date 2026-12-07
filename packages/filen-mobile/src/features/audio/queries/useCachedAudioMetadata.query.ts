import { useQuery, type Query, type UseQueryOptions, type UseQueryResult } from "@tanstack/react-query"
import { sortParams } from "@filen/shared"
import { queryUpdater } from "@/queries/client"
import { type FileSource, fileSourceKey, resolveDriveFileItem } from "@/queries/fileSource"
import audioCache, { isMetadataServable, type Metadata } from "@/features/audio/audioCache"

export const BASE_QUERY_KEY = "useCachedAudioMetadataQuery"

// A null result (no tags, or a swallowed transient failure) is retried at most once per window, so
// mounts and reconnects can't re-download a track forever.
export const NULL_METADATA_RETRY_MS = 10 * 60 * 1000

// Mounts and reconnects otherwise re-read the sidecar, or re-download the whole track once it expired.
export function refetchUnlessServable(query: Query<Metadata, Error>, now: number = Date.now()): boolean | "always" {
	if (query.state.status !== "success") {
		return "always"
	}

	if (query.state.data === null) {
		return now - query.state.dataUpdatedAt >= NULL_METADATA_RETRY_MS ? "always" : false
	}

	return isMetadataServable(query.state.data) ? false : "always"
}

// Sidecar only, for list rows and the now-playing display: never downloads or parses a track.
export async function fetchData(params: FileSource): Promise<Metadata> {
	if (params.type === "drive") {
		const item = resolveDriveFileItem(params.data)

		if (!item) {
			throw new Error("Drive item not found or is not a file")
		}

		return await audioCache.getCachedMetadata({
			item: {
				type: "drive",
				data: item
			}
		})
	}

	return await audioCache.getCachedMetadata({
		item: {
			type: "external",
			data: params.data
		}
	})
}

function queryKeyFor(params: FileSource): unknown[] {
	return [BASE_QUERY_KEY, sortParams(fileSourceKey(params))]
}

// The row query's data for a track, if any (no disk read).
export function cachedAudioMetadataQueryGet(uuid: string): Metadata | undefined {
	return queryUpdater.get<Metadata>(
		queryKeyFor({
			type: "drive",
			data: {
				uuid
			}
		})
	)
}

// Called once a load wrote (or read) the sidecar, so rows pick it up without another disk read.
export function cachedAudioMetadataQuerySet({ uuid, metadata }: { uuid: string; metadata: Metadata }): void {
	if (metadata === null) {
		return
	}

	queryUpdater.set<Metadata>(
		queryKeyFor({
			type: "drive",
			data: {
				uuid
			}
		}),
		metadata
	)
}

export function useCachedAudioMetadataQuery(
	params: FileSource,
	options?: Omit<UseQueryOptions<Metadata, Error>, "queryKey" | "queryFn">
): UseQueryResult<Metadata, Error> {
	return useQuery({
		refetchOnMount: refetchUnlessServable,
		refetchOnReconnect: false,
		...options,
		// Key off identity only (fileSourceKey strips the by-value item).
		queryKey: queryKeyFor(params),
		queryFn: () => fetchData(params)
	})
}

export default useCachedAudioMetadataQuery
