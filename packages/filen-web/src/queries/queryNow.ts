import { onlineManager, type DefaultError, type QueryExecuteOptions, type QueryKey } from "@tanstack/react-query"
import { queryClient } from "@/queries/client"
import { ErrorWithDTO, type ErrorDTO } from "@/lib/sdk/errors"

// What an imperative read rejects with offline (carried by an ErrorWithDTO): a network-class SDK kind, so the
// existing error labels ("Network error…") and the network-failure handling apply unchanged.
export const OFFLINE_QUERY_ERROR: ErrorDTO = { species: "sdk", kind: "Reqwest", label: "", message: "offline" }

export interface QueryNowOptions {
	// Offline, answer from held data however stale (on unless false). Off for a read whose held answer may point
	// somewhere wrong, which must fail rather than act on it.
	useHeldOffline?: boolean
}

// queryClient.query for an imperative read that must answer now. A network query on networkMode "online" pauses
// offline until the connection returns, which would leave an awaiting action (and any lock it holds) waiting.
// Online it is query(). Offline, held data answers as is (stale or invalidated too, select applied, no fetch
// started: the query's observers refetch on reconnect); with nothing held it rejects at once.
export function queryNow<
	TQueryFnData,
	TError = DefaultError,
	TData = TQueryFnData,
	TQueryData = TQueryFnData,
	TQueryKey extends QueryKey = QueryKey
>(
	options: QueryExecuteOptions<TQueryFnData, TError, TData, TQueryData, TQueryKey>,
	{ useHeldOffline = true }: QueryNowOptions = {}
): Promise<TData> {
	if (onlineManager.isOnline()) {
		return queryClient.query(options)
	}

	const defaulted = queryClient.defaultQueryOptions(options)

	if (defaulted.networkMode === "always") {
		return queryClient.query(options)
	}

	// "static" is never stale, so query() returns the held data without fetching.
	if (useHeldOffline && queryClient.getQueryCache().get(defaulted.queryHash)?.state.data !== undefined) {
		return queryClient.query({ ...options, staleTime: "static" })
	}

	return Promise.reject(new ErrorWithDTO(OFFLINE_QUERY_ERROR))
}
