import { useQuery, type UseQueryOptions, type UseQueryResult } from "@tanstack/react-query"
import { sortParams } from "@filen/shared"
import { type FileSource, fileSourceKey, resolveDriveFileItem } from "@/queries/fileSource"
import audioCache, { type Metadata } from "@/features/audio/audioCache"
import { cachedAudioMetadataQuerySet, refetchUnlessServable } from "@/features/audio/queries/useCachedAudioMetadata.query"

export const BASE_QUERY_KEY = "useAudioMetadataQuery"

export async function fetchData(
	params: FileSource & {
		signal?: AbortSignal
	}
) {
	if (params.type === "drive") {
		const item = resolveDriveFileItem(params.data)

		if (!item) {
			throw new Error("Drive item not found or is not a file")
		}

		const metadata = await audioCache.getMetadata({
			item: {
				type: "drive",
				data: item
			},
			signal: params.signal
		})

		// A full load may have just written the sidecar the list rows read.
		cachedAudioMetadataQuerySet({
			uuid: params.data.uuid,
			metadata
		})

		return metadata
	}

	return await audioCache.getMetadata({
		item: {
			type: "external",
			data: params.data
		},
		signal: params.signal
	})
}

export function useAudioMetadataQuery(
	params: FileSource,
	options?: Omit<UseQueryOptions<Metadata, Error>, "queryKey" | "queryFn">
): UseQueryResult<Awaited<ReturnType<typeof fetchData>>, Error> {
	const query = useQuery({
		refetchOnMount: refetchUnlessServable,
		refetchOnReconnect: refetchUnlessServable,
		...options,
		// Key off identity only (fileSourceKey strips the by-value item).
		queryKey: [BASE_QUERY_KEY, sortParams(fileSourceKey(params))],
		queryFn: ({ signal }) =>
			fetchData({
				...params,
				signal
			})
	})

	return query
}

export default useAudioMetadataQuery
