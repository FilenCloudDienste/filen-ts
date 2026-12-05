import { useEffect } from "react"
import { useQuery } from "@tanstack/react-query"
import type { DirectoryRouteState } from "@/features/drive/lib/directoryRoute"
import { subscribeBranchChanges } from "@/features/drive/lib/branchChanges"
import type { DriveItem } from "@/features/drive/lib/item"
import type { DriveVariant } from "@/features/drive/lib/preferences"
import { driveListingQueryKey } from "@/features/drive/queries/drive"
import { queryClient } from "@/queries/client"
import { sdkApi } from "@/lib/sdk/client"

// What a route's chain names: lib/directoryRoute.ts's verdicts, and for Shared by me a directory that is still in the
// user's drive but no longer under that share.
export type DirectoryRouteVerdict = DirectoryRouteState | { kind: "unshared" }

// Every route check; a restore re-runs them, as its directory may be on any of them.
export function invalidateDirectoryRoutes(): void {
	void queryClient.invalidateQueries({ queryKey: ["drive", "route"] })
}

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
		queryKey: ["drive", "route", variant, key, listingGone],
		queryFn: async (): Promise<DirectoryRouteVerdict> => {
			const state: DirectoryRouteState = await sdkApi.resolveDirectoryRoute(key.split("/"), listingGone)

			return variant === "sharedOut" && (state.kind === "ok" || state.kind === "moved") ? { kind: "unshared" } : state
		},
		enabled: checked,
		// The worker answers from its cache first, so this runs offline too.
		networkMode: "always",
		staleTime: Infinity,
		retry: false
	})

	// A restore or move of a directory on the chain (here or elsewhere) reads it again.
	useEffect(() => {
		if ((variant !== "drive" && variant !== "sharedOut") || key === "") {
			return
		}

		const onPath = new Set(key.split("/"))

		return subscribeBranchChanges(change => {
			if (onPath.has(change.uuid)) {
				void queryClient.invalidateQueries({ queryKey: ["drive", "route", variant, key] })
			}
		})
	}, [variant, key])

	if (!checked || query.status === "error") {
		return null
	}

	return query.data
}
