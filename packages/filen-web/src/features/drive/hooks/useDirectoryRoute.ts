import { useEffect } from "react"
import { useQuery } from "@tanstack/react-query"
import type { DirectoryRouteState } from "@/features/drive/lib/directoryRoute"
import { DIRECTORY_ROUTE_QUERY_KEY } from "@/features/drive/lib/directoryRouteChecks"
import { subscribeBranchChanges } from "@/features/drive/lib/branchChanges"
import type { DriveItem } from "@/features/drive/lib/item"
import type { DriveVariant } from "@/features/drive/lib/preferences"
import { driveListingQueryKey } from "@/features/drive/queries/drive"
import { queryClient } from "@/queries/client"
import { noDiskPersister } from "@/queries/persist"
import { sdkApi } from "@/lib/sdk/client"

// What a route's chain names: lib/directoryRoute.ts's verdicts, and for Shared by me a directory that is still in the
// user's drive but no longer under that share.
export type DirectoryRouteVerdict = DirectoryRouteState | { kind: "unshared" }

export { invalidateDirectoryRoutes } from "@/features/drive/lib/directoryRouteChecks"

// Whether the cached My Drive listings already show the chain: each directory a row of the listing before it (the
// root's for the first). A click-through's always is, so it is never asked again; no listing holds a trashed directory.
// Read once per chain (the compiler keeps it for the same path).
function chainCached(path: readonly string[]): boolean {
	return path.every((uuid, index) => {
		const listing = queryClient.getQueryData<readonly DriveItem[]>(
			driveListingQueryKey({ variant: "drive", uuid: index === 0 ? null : (path[index - 1] ?? null) })
		)

		return listing?.some(item => item.type === "directory" && item.data.uuid === uuid) === true
	})
}

// What the route's chain names. `undefined` while it is read; `null` when there is nothing to report: a listing with no
// chain of the user's own, the root, a chain the cached listings show, or a check that failed (the listing then shows
// what it would anyway). `listingGone`: the directory's listing failed as not there (isDirectoryGoneError); what is
// cached may then be out of date, so the check asks the server.
// My Drive is checked on every chain the cache does not show (a deep link, a bookmark); Shared by me, whose chains
// start at a shared directory anywhere in the drive, only once its listing failed: it is then in the trash, gone, or
// still in the drive but no longer shared.
export function useDirectoryRoute(
	variant: DriveVariant,
	path: readonly string[],
	listingGone: boolean
): DirectoryRouteVerdict | null | undefined {
	const key = path.join("/")
	const checked =
		path.length > 0 && ((variant === "drive" && (listingGone || !chainCached(path))) || (variant === "sharedOut" && listingGone))
	const query = useQuery({
		queryKey: [...DIRECTORY_ROUTE_QUERY_KEY, variant, key, listingGone],
		queryFn: async (): Promise<DirectoryRouteVerdict> => {
			const state: DirectoryRouteState = await sdkApi.resolveDirectoryRoute(key.split("/"), listingGone)

			return variant === "sharedOut" && (state.kind === "ok" || state.kind === "moved") ? { kind: "unshared" } : state
		},
		enabled: checked,
		// The worker answers from its cache first, so this runs offline too.
		networkMode: "always",
		// Nothing tells of a restore or move made while the app was closed or the socket down, so a verdict that keeps the
		// directory from being listed is asked again on every mount and focus, and none is kept on disk. One that holds
		// ends with its directory's listing failing.
		staleTime: ({ state }) => (state.data?.kind === "ok" ? Infinity : 0),
		persister: noDiskPersister,
		retry: false
	})

	// A move or trash of a directory on the chain (here or elsewhere) reads it again; a restore reads them all
	// (invalidateDirectoryRoutesAfterRestore).
	useEffect(() => {
		if ((variant !== "drive" && variant !== "sharedOut") || key === "") {
			return
		}

		const onPath = new Set(key.split("/"))

		return subscribeBranchChanges(change => {
			if (onPath.has(change.uuid)) {
				void queryClient.invalidateQueries({ queryKey: [...DIRECTORY_ROUTE_QUERY_KEY, variant, key] })
			}
		})
	}, [variant, key])

	if (!checked) {
		return null
	}

	const verdict = query.data

	// A held chain is followed only once it is asked again: the directory may be back, and two chains held for each other
	// would send the route back and forth.
	if (verdict?.kind === "moved" && query.isFetching) {
		return undefined
	}

	// Asked again without an answer (offline), any other verdict stands.
	if (query.status === "error") {
		return verdict === undefined || verdict.kind === "moved" ? null : verdict
	}

	return verdict
}
