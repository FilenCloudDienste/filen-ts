import { useQuery, type UseQueryResult } from "@tanstack/react-query"
import { noDiskPersister } from "@/queries/persist"
import { getTrustedDomains } from "@/lib/trustedLinks/trustedDomains"

// Cached read of the persisted trust set, shared by every gated link in the tree. A write (trustDomain)
// is awaited and followed by this query's refetch. Never in the persisted query cache: the set has a kv row of its
// own, and a Set comes back from the query envelope as an empty object.
export function useTrustedDomainsQuery(): UseQueryResult<ReadonlySet<string>> {
	return useQuery({
		queryKey: ["trustedLinks", "domains"] as const,
		queryFn: getTrustedDomains,
		networkMode: "always",
		persister: noDiskPersister
	})
}
