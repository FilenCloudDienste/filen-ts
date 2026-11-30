import { onlineManager, type DefaultError, type QueryExecuteOptions, type QueryKey } from "@tanstack/react-query"
import { queryClient } from "@/queries/client"
import { ErrorWithDTO, type ErrorDTO } from "@/lib/sdk/errors"

// What an imperative read rejects with offline (carried by an ErrorWithDTO): a network-class SDK kind, so the
// existing error labels ("Network error…") and the network-failure handling apply unchanged.
export const OFFLINE_QUERY_ERROR: ErrorDTO = { species: "sdk", kind: "Reqwest", label: "", message: "offline" }

// queryClient.query for an imperative read that must answer now. A network query on networkMode "online" pauses
// offline until the connection returns, which would leave an awaiting action (and any lock it holds) waiting. Held
// data that query() would return without fetching still answers; otherwise, offline, it rejects at once.
export function queryNow<
	TQueryFnData,
	TError = DefaultError,
	TData = TQueryFnData,
	TQueryData = TQueryFnData,
	TQueryKey extends QueryKey = QueryKey
>(options: QueryExecuteOptions<TQueryFnData, TError, TData, TQueryData, TQueryKey>): Promise<TData> {
	if (onlineManager.isOnline()) {
		return queryClient.query(options)
	}

	const defaulted = queryClient.defaultQueryOptions(options)

	if (defaulted.networkMode === "always") {
		return queryClient.query(options)
	}

	const query = queryClient.getQueryCache().get<TQueryFnData, TError, TQueryData, TQueryKey>(defaulted.queryHash)
	const staleTime = typeof defaulted.staleTime === "function" && query !== undefined ? defaulted.staleTime(query) : defaulted.staleTime

	if (query?.state.data !== undefined && typeof staleTime !== "function" && !query.isStaleByTime(staleTime)) {
		return queryClient.query(options)
	}

	return Promise.reject(new ErrorWithDTO(OFFLINE_QUERY_ERROR))
}
