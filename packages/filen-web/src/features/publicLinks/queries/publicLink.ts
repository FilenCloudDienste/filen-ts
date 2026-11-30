import { useQuery, type UseQueryResult } from "@tanstack/react-query"
import type { LinkedFile, DirPublicInfo, LinkedDirsAndFiles, AnyLinkedDir, DirPublicLink, DirSizeResponse } from "@filen/sdk-rs"
import { sdkApi } from "@/lib/sdk/client"
import { cachedQueriesWithPrefix } from "@/queries/patch"
import { noDiskPersister } from "@/queries/persist"
import type { DriveItem } from "@/features/drive/lib/item"
import { DRIVE_LISTING_KEY_PREFIX, type DriveListingParams } from "@/features/drive/queries/drive"
import { isNetworkClassError } from "@/lib/sdk/retry"
import { publicLinkQueryKey, secretFingerprint, linkFingerprint } from "@/features/publicLinks/lib/queryKey.logic"
import { getPublicViewMode } from "@/features/publicLinks/lib/viewMode"
import type { DriveViewMode } from "@/features/drive/lib/preferences"

// ★ SECURITY: the decryption key AND any visitor-typed password MUST NOT appear in a react-query key —
// every secret travels ONLY through the queryFn closures below; the key carries a non-secret djb2
// fingerprint of it (queryKey.logic.ts) so a query re-runs when the fragment key or password changes.

// A public resolution must leave nothing on this browser's disk, hence noDiskPersister. No socket
// reaches this unauthenticated surface, so a resolved read is a snapshot: a focus or a return
// to a visited level serves it, and the error retry or a reload re-reads. With no events to miss while
// offline, a reconnect only re-runs a read that last failed on the wire.
const publicQueryOptions = {
	retry: false,
	persister: noDiskPersister,
	staleTime: Infinity,
	refetchOnWindowFocus: false,
	refetchOnReconnect: (query: { state: { error: Error | null } }) => (isNetworkClassError(query.state.error) ? "always" : false)
} as const

// FILE link resolution against the UNAUTHENTICATED worker surface. `password` is undefined until the
// visitor supplies one; a protected file throws until it matches (mapped to the password gate by the
// caller's fileAccessState). `uuid`/`key` null (unresolvable fragment) keeps the query disabled.
export function usePublicFile(uuid: string | null, key: string | null, password: string | undefined): UseQueryResult<LinkedFile> {
	const enabled = uuid !== null && key !== null

	return useQuery({
		queryKey: publicLinkQueryKey("file", uuid ?? "disabled", secretFingerprint(key ?? undefined, password)),
		queryFn: () => sdkApi.getLinkedFileAnon(uuid ?? "", key ?? "", password),
		enabled,
		...publicQueryOptions
	})
}

// DIRECTORY link info — root handle, link handle, and the up-front hasPassword flag. Resolves WITHOUT
// a password (the password is validated separately by listing the root with it set).
export function usePublicDirInfo(uuid: string | null, key: string | null): UseQueryResult<DirPublicInfo> {
	const enabled = uuid !== null && key !== null

	return useQuery({
		queryKey: publicLinkQueryKey("dirInfo", uuid ?? "disabled", secretFingerprint(key ?? undefined)),
		queryFn: () => sdkApi.getDirPublicLinkInfoAnon(uuid ?? "", key ?? ""),
		enabled,
		...publicQueryOptions
	})
}

// Aggregate size + item counts for one level's header. Best-effort (the header renders without it
// until it lands), so a failure is silent — it never blocks the listing.
export function usePublicDirSize(args: {
	levelUuid: string | null
	dir: AnyLinkedDir | null
	link: DirPublicLink | null
}): UseQueryResult<DirSizeResponse> {
	const { levelUuid, dir, link } = args
	const enabled = levelUuid !== null && dir !== null && link !== null

	return useQuery({
		queryKey: publicLinkQueryKey("size", levelUuid ?? "disabled", linkFingerprint(link)),
		queryFn: () => {
			if (dir === null || link === null) {
				throw new Error("public-link size invoked without a resolved directory")
			}

			return sdkApi.getLinkedDirSizeAnon({ dir, link })
		},
		enabled,
		...publicQueryOptions
	})
}

// Shared with the directory password check, which seeds the root level with the listing it already read.
export function publicDirListingQueryKey(levelUuid: string | null, link: DirPublicLink | null) {
	return publicLinkQueryKey("listing", levelUuid ?? "disabled", linkFingerprint(link))
}

// One directory LEVEL's listing. Keyed by that level's own uuid plus a fingerprint of the link key +
// password, so entering a subfolder is a fresh cache entry and a password change re-runs every level.
// The `dir`/`link` handles ride the closure only — never the key.
export function usePublicDirListing(args: {
	levelUuid: string | null
	dir: AnyLinkedDir | null
	link: DirPublicLink | null
}): UseQueryResult<LinkedDirsAndFiles> {
	const { levelUuid, dir, link } = args
	const enabled = levelUuid !== null && dir !== null && link !== null

	return useQuery({
		queryKey: publicDirListingQueryKey(levelUuid, link),
		queryFn: () => {
			if (dir === null || link === null) {
				throw new Error("public-link listing invoked without a resolved directory")
			}

			return sdkApi.listLinkedDirAnon(dir, link)
		},
		enabled,
		...publicQueryOptions
	})
}

// Whether the visitor on a public-link page is signed in. Boot has already restored any session by the
// time these routes render, and a sign-in or sign-out in another tab reloads this one. One in this tab
// doesn't: it navigates within the app, so the answer is dropped once the link page is left and read
// again, from the worker without a request, on the way back.
export function usePublicVisitorSignedIn(): UseQueryResult<boolean> {
	return useQuery({
		queryKey: ["publicLinks", "signedIn"],
		queryFn: () => sdkApi.hasClient(),
		networkMode: "always",
		staleTime: Infinity,
		gcTime: 0,
		refetchOnWindowFocus: false,
		persister: noDiskPersister
	})
}

// An owned drive listing already in the cache that holds the item. "sharedIn" lists other people's
// items, so it never proves ownership.
function isInCachedOwnedListing(uuid: string): boolean {
	return cachedQueriesWithPrefix(DRIVE_LISTING_KEY_PREFIX).some(query => {
		const params = query.queryKey[2] as DriveListingParams | undefined

		return (
			params?.variant !== "sharedIn" && (query.state.data as DriveItem[] | undefined)?.some(item => item.data.uuid === uuid) === true
		)
	})
}

// Whether "Save to Cloud Drive" applies: the visitor is signed in and the link isn't their own. An owned
// item already in a cached listing answers without a request; otherwise one owner lookup does. A null
// uuid never is.
export function useLinkSaveable(kind: "file" | "directory", uuid: string | null): boolean {
	const signedIn = usePublicVisitorSignedIn()
	const owned = useQuery({
		queryKey: ["publicLinks", "owned", kind, uuid],
		queryFn: async () => uuid !== null && (isInCachedOwnedListing(uuid) || (await sdkApi.ownsItem(kind, uuid))),
		enabled: signedIn.data === true && uuid !== null,
		...publicQueryOptions
	})

	return signedIn.data === true && owned.data === false
}

// The directory listing's list or grid (viewMode.ts), read from the kv store like the drive's own view preference: the
// caller awaits the setter, then refetches this.
export function usePublicViewModeQuery(): UseQueryResult<DriveViewMode> {
	return useQuery({
		queryKey: ["publicLinks", "viewMode"] as const,
		queryFn: getPublicViewMode,
		networkMode: "always",
		staleTime: Infinity,
		refetchOnWindowFocus: false,
		persister: noDiskPersister
	})
}
