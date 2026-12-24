import { useQuery, type UseQueryOptions, type UseQueryResult } from "@tanstack/react-query"
import { queryUpdater, type QueryUpdater } from "@/queries/client"
import { createReadPatches } from "@/queries/readPatches"

export type FixedKeyQueryOptions = Omit<UseQueryOptions, "queryKey" | "queryFn">

// The hook, cache patch and cache read of a parameterless query cached under the single key [baseKey].
// `empty` is what a function updater patches when nothing is cached yet; a thunk, so an updater that
// mutates its input can never corrupt a shared instance. `keepWritesDuringRead` applies the patches that land during
// a read to its result (see createReadPatches): set it only when every updater is safe to apply twice.
export function createFixedKeyQuery<T>({
	baseKey,
	fetchData,
	empty,
	defaultOptions,
	keepWritesDuringRead = false
}: {
	baseKey: string
	fetchData: (params: { signal: AbortSignal }) => Promise<T>
	empty: () => NoInfer<T>
	defaultOptions?: FixedKeyQueryOptions
	keepWritesDuringRead?: boolean
}) {
	const queryKey = [baseKey]
	const readPatches = keepWritesDuringRead ? createReadPatches<T>() : null

	// The query's own read, for a queryFn outside the hook.
	const read = async (params: { signal: AbortSignal }): Promise<T> =>
		readPatches ? (await readPatches.read(queryKey, () => fetchData(params))).patched : await fetchData(params)

	return {
		read,
		useQuery: function useFixedKeyQuery(options?: FixedKeyQueryOptions): UseQueryResult<T, Error> {
			const query = useQuery({
				...defaultOptions,
				...options,
				queryKey,
				queryFn: ({ signal }) =>
					read({
						signal
					})
			})

			return query as UseQueryResult<T, Error>
		},
		// `onlyCached` is for a patch that changes nothing in an empty value: written over a read that failed or is still
		// under way, it would pass as a loaded, empty one. A read under way still gets it.
		update({ updater, onlyCached = false }: { updater: QueryUpdater<T>; onlyCached?: boolean }): void {
			readPatches?.record(queryKey, updater)

			if (onlyCached && queryUpdater.get<T>(queryKey) === undefined) {
				return
			}

			queryUpdater.set<T>(queryKey, prev => {
				return typeof updater === "function" ? (updater as (prev: T) => T)(prev ?? empty()) : updater
			})
		},
		get(): T | undefined {
			return queryUpdater.get<T>(queryKey)
		}
	}
}
