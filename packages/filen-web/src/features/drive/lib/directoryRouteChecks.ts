import { queryClient } from "@/queries/client"

// Every route check (hooks/useDirectoryRoute.ts) starts its key with this. Released versions wrote these queries to
// disk, so queries/persist.ts deletes such rows.
export const DIRECTORY_ROUTE_QUERY_KEY = ["drive", "route"] as const

// Every route check; a restore re-runs them, as its directory may be on or above any of them. Resolves once the ones on
// screen were read again, whatever they answered.
export function invalidateDirectoryRoutes(): Promise<void> {
	return queryClient.invalidateQueries({ queryKey: DIRECTORY_ROUTE_QUERY_KEY })
}

// How long a restored directory waits for the ones restored right after it.
const RESTORED_ROUTES_DELAY_MS = 250

let restoredTimer: ReturnType<typeof setTimeout> | undefined

// invalidateDirectoryRoutes for a restored directory: a bulk restore's replies and echoes come one by one, and each
// would ask the check on screen again.
export function invalidateDirectoryRoutesAfterRestore(): void {
	restoredTimer ??= setTimeout(() => {
		restoredTimer = undefined

		void invalidateDirectoryRoutes()
	}, RESTORED_ROUTES_DELAY_MS)
}
