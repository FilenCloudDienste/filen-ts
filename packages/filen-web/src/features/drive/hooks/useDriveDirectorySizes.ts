import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react"
import { queryClient } from "@/queries/client"
import { queryNow } from "@/queries/queryNow"
import { useIsOnline } from "@/lib/useIsOnline"
import { type DriveItem } from "@/features/drive/lib/item"
import { directorySizeQueryOptions } from "@/features/drive/queries/drive"
import {
	collectDirectorySizes,
	directorySizePrefetchTargets,
	isDirectorySizeSuccessEvent
} from "@/features/drive/hooks/useDriveDirectorySizes.logic"

// Feeds REAL directory sizes to the listing's row size column (and, at sort time, the size sort).
// Directories are constructed with a synthetic 0n size (item.ts's narrowItem) — their true recursive
// sizes live only in the useDirectorySizeQuery cache a row would otherwise mount individually. This
// hook makes that cache usable in bulk, cheaply, from ONE call site (directoryListing.tsx):
//
//   - PREFETCH, don't observe: every directory in the listing (capped, see logic) gets an
//     observer-less `query` under the exact key a row would use (shared directorySizeQueryOptions
//     builder) — deduped against any in-flight row fetch, skipped while the cached value is fresh
//     (15min staleTime), so the cost stays flat for many-directory listings. Failures are caught and
//     dropped; an affected directory just stays on the 0n fallback until a later fetch lands.
//   - ONE cache subscription total (not one per directory): a single filtered QueryCache listener
//     bumps a version counter as size results land, and the map is rebuilt from synchronous
//     getQueryData reads. O(1) reactive footprint regardless of directory count.
//
// The version counter + useMemo is load-bearing, not micro-perf: it is the reactivity bridge to an
// external mutable store (the query cache), and the memo keeps the returned map's identity stable so
// a row/sort re-runs only when a size actually lands. Returns undefined while `enabled` is false (grid
// view, where nothing displays a size — see directoryListing.tsx's own call site) so the caller takes
// its zero-cost path.
//
// Results landing within one frame coalesce into a single bump: each getDirSize reply arrives in its own
// worker message, and a cold many-directory listing would otherwise re-render once per directory.
//
// `prefetch: false` keeps reading whatever sizes are already cached but fires no new size walks — a
// subtree search's hits span the whole drive, so warming every one of them is a recursive server-side
// walk per hit for rows mostly off-screen.
//
// useSyncExternalStore, not a useEffect+useState subscription: a plain effect attaches its listener
// AFTER the commit that produced the render it reacts to, leaving a real gap on initial mount (or any
// remount, e.g. navigating into a listing with directories already mid-prefetch from a previous mount)
// where a size-success event lands between this component's render and its subscribe effect running —
// that event bumps nothing, and the affected directory sticks on the 0n fallback under size-sort until
// some LATER, unrelated size event happens to bump the version and drag it in. useSyncExternalStore
// closes exactly that gap: React re-checks the snapshot immediately after subscribing and re-renders
// if it already moved, so no event landing in that window is ever silently missed.
export function useDriveDirectorySizes({
	items,
	enabled,
	prefetch
}: {
	items: DriveItem[] | undefined
	enabled: boolean
	// On unless false.
	prefetch?: boolean
}): ReadonlyMap<string, number> | undefined {
	// The store's "value" is a monotonic counter kept OUTSIDE React state (a ref, not useState) — only
	// its identity change matters to useSyncExternalStore, never the number itself.
	const versionRef = useRef(0)

	const subscribe = useCallback(
		(onStoreChange: () => void) => {
			if (!enabled) {
				return () => undefined
			}

			let frame: number | null = null

			const unsubscribe = queryClient.getQueryCache().subscribe(event => {
				if (frame !== null || !isDirectorySizeSuccessEvent(event)) {
					return
				}

				frame = requestAnimationFrame(() => {
					frame = null
					versionRef.current += 1
					onStoreChange()
				})
			})

			return () => {
				unsubscribe()

				if (frame !== null) {
					cancelAnimationFrame(frame)
				}
			}
		},
		[enabled]
	)

	const getSnapshot = useCallback(() => versionRef.current, [])

	const version = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
	const isOnline = useIsOnline()

	// Re-runs when reachability returns: a reconnect's listing refetch with unchanged data keeps the `items`
	// reference, and these observer-less reads are not refetched on reconnect, so sizes missed offline would
	// stay on the 0n fallback. Offline it fires nothing: every walk would reject.
	useEffect(() => {
		if (!enabled || prefetch === false || items === undefined || !isOnline) {
			return
		}

		for (const item of directorySizePrefetchTargets(items)) {
			// `query` rejects where the retired `prefetchQuery` swallowed; this is best-effort warming
			// with no observer, so a failure stays silent rather than becoming an unhandled rejection.
			void queryNow(directorySizeQueryOptions(item)).catch(() => undefined)
		}
	}, [enabled, prefetch, items, isOnline])

	// version is bumped by the subscription above as directory-size results land; passing it into the
	// collector keys the memo on it under both exhaustive-deps and the React Compiler.
	return useMemo(() => {
		if (!enabled || items === undefined) {
			return undefined
		}

		return collectDirectorySizes(items, queryClient, version)
	}, [enabled, items, version])
}
