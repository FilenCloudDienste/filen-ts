import { useEffect, useSyncExternalStore } from "react"
import { replaceEqualDeep, useQueries, type FetchStatus, type Query, type SetDataOptions } from "@tanstack/react-query"
import type { FileMeta, UuidStr } from "@filen/sdk-rs"
import { sdkApi } from "@/lib/sdk/client"
import { currentSocketEpoch, socketLiveSince } from "@/lib/sdk/socketSession"
import { queryClient } from "@/queries/client"
import { removeQueriesAndPersisted } from "@/queries/persist"
import { createPatchedQueryWriter } from "@/queries/persistPatched"
import {
	cachedQueriesWithPrefix,
	cachedQuery,
	cancelInFlightIfCached,
	invalidateJoiningInFlight,
	isReadAgainQueued,
	setQueryDataKeepInvalidated
} from "@/queries/patch"
import { shareRows } from "@/queries/shareRows"
import { narrowItem, withFileMeta, type DriveItem } from "@/features/drive/lib/item"
import { isPhotoCandidate, isPhotoCandidateMeta, isPhotoCategory } from "@/features/photos/lib/predicate"
import { subscribeFileKindVerdicts } from "@/features/drive/lib/fileKindVerdicts"
import { itemFileKind } from "@/features/drive/lib/preview.logic"
import { createListenerSet } from "@/lib/listenerSet"
import { mergePhotosByCaptureDesc, placePhotos, sortPhotosByCaptureDesc, type PhotoItem } from "@/features/photos/lib/captureSort"
import { outermostOfRoots, useDirectoryRootChains } from "@/lib/directoryRoots"
import { photoFolderPaths } from "@/features/photos/lib/search"
import { isOwnSave } from "@/features/preview/lib/ownSaves"
import { shouldResetRootOnError } from "@/features/photos/lib/root"
import { asErrorDTO } from "@/lib/sdk/errors"

// Owns the photos query-key namespace (["photos", …], per client.ts's [domain, entity, params?]
// taxonomy) — separate from ["drive", "listing", …] because a local mutation (favorite/trash/rename)
// on a photos tile must patch THIS key, not drive's own (driveListingQueryUpdate only ever touches
// ["drive", …] keys — see photosListingQueryUpdate below and features/photos/lib/actions.ts, which
// wraps drive's shared mutations with the extra patch this key needs).
export const PHOTOS_LISTING_KEY_PREFIX = ["photos", "listing"] as const

export function photosListingQueryKey(rootUuid: string) {
	return [...PHOTOS_LISTING_KEY_PREFIX, rootUuid] as const
}

export interface PhotosListing {
	// Photos and the files a content verdict could still make one (isPhotoCandidate); what shows is
	// decided as it is read (usePhotosTimeline).
	photos: PhotoItem[]
	// Path below the root of each directory directly holding a photo, for search (photoFolderPaths).
	folders: Record<string, string>
}

// A listing changed in place is written to disk too, or a restart shows the photos of its last walk until the next
// one is through, and for as long as it stays offline. Serializing 50,000 photos takes about 330 ms, hence the
// long pause.
const LISTING_PERSIST_IDLE_MS = 30_000
const listingWriter = createPatchedQueryWriter(LISTING_PERSIST_IDLE_MS)

function patchListing(query: Query, listing: PhotosListing): void {
	const before = query.state.data

	setQueryDataKeepInvalidated(query, listing, patchDataOptions(query.queryKey[2], query))

	if (query.state.data !== before) {
		listingWriter.later(query)
	}
}

// Roots whose latest walk ran entirely under a live socket. A persisted listing restores with its
// original read time, the socket can't replay what changed while the app was closed, and a walk it
// wasn't up for may predate an event it never delivered.
const readThisSession = new Set<string>()

// Whether events alone keep the root's listing current: they mark it stale, so it needs no re-read by age.
export function photosListingReadThisSession(rootUuid: string): boolean {
	return readThisSession.has(rootUuid)
}

// A patch is not a walk: a listing events don't keep current keeps its read time, or it would look freshly read
// while still missing what changed before the patch.
function patchDataOptions<T>(rootUuid: unknown, query: Query<T>): SetDataOptions | undefined {
	return typeof rootUuid === "string" && readThisSession.has(rootUuid) ? undefined : { updatedAt: query.state.dataUpdatedAt }
}

// Favorite flips that land while a walk runs, one map per walk. The walk may have read a flag before its
// flip, so it applies them to what it returns. The echo carries the whole change, the new flag, so unlike
// an event that can change which photos are listed, a favorite never costs another walk.
const flipsDuringWalks = new Set<Map<string, boolean>>()

// The same array when no flip changes a flag.
function withFavoriteFlips(photos: PhotoItem[], flips: ReadonlyMap<string, boolean>): PhotoItem[] {
	if (flips.size === 0) {
		return photos
	}

	let next: PhotoItem[] | undefined

	for (let index = 0; index < photos.length; index++) {
		const photo = photos[index]
		const favorited = photo === undefined ? undefined : flips.get(photo.data.uuid)

		if (photo !== undefined && favorited !== undefined && favorited !== photo.data.favorited) {
			next ??= photos.slice()
			next[index] = { ...photo, data: { ...photo.data, favorited } }
		}
	}

	return next ?? photos
}

// Photos that arrive while a walk runs, by root and uuid, for its latest walk: it may have read their directory
// before they landed, and what it returns also proves whether that directory sits under the root. A stream of
// uploads then doesn't keep walks running back to back.
const arrivalsDuringWalk = new Map<string, Map<string, PhotoItem>>()

// Directories photos arrived in, by root and uuid: "outside" once a walk that began after such an arrival returned
// without them, until then the event of the first arrival (photosEventSeq). The worker's directory cache holds only what
// was browsed or walked, so for any other directory outside the root each upload into it would set off a walk. Forgotten
// whenever a directory moved or was restored.
const arrivalDirs = new Map<string, Map<string, number | "outside">>()

function isKnownOutside(rootUuid: string, dirUuid: string): boolean {
	return arrivalDirs.get(rootUuid)?.get(dirUuid) === "outside"
}

function noteArrivalDir(rootUuid: string, dirUuid: string, seq: number): void {
	const noted = arrivalDirs.get(rootUuid)

	if (noted === undefined) {
		arrivalDirs.set(rootUuid, new Map([[dirUuid, seq]]))
	} else if (!noted.has(dirUuid)) {
		noted.set(dirUuid, seq)
	}
}

// What a walk that began at event `walkSeq` and returned `dirs` proves about them.
function placeArrivalDirs(rootUuid: string, dirs: ReadonlySet<string>, walkSeq: number): void {
	const noted = arrivalDirs.get(rootUuid)

	for (const [dirUuid, seq] of noted ?? []) {
		if (dirs.has(dirUuid)) {
			noted?.delete(dirUuid)
		} else if (seq !== "outside" && seq <= walkSeq) {
			noted?.set(dirUuid, "outside")
		}
	}
}

// Photos that arrived in a listed directory or were renamed, and listed ones that were removed (null), by root and uuid,
// waiting to change the listing together: each write filters and lays out the whole timeline again. The latest change of
// a photo counts, and every other event and local change lands them first (flushQueuedChanges), so it finds the
// listing they leave.
let queuedChanges = new Map<string, Map<string, PhotoItem | null>>()
let queuedChangesTimer: ReturnType<typeof setTimeout> | undefined

const QUEUED_CHANGES_MS = 250

// `atOnce`: with nothing waiting it shows at once; the ones that follow it land together.
function queueChange(rootUuid: string, uuid: string, photo: PhotoItem | null, atOnce: boolean): void {
	const queued = queuedChanges.get(rootUuid)

	if (queued === undefined) {
		queuedChanges.set(rootUuid, new Map([[uuid, photo]]))
	} else {
		queued.set(uuid, photo)
	}

	if (queuedChangesTimer === undefined) {
		queuedChangesTimer = setTimeout(flushQueuedChanges, QUEUED_CHANGES_MS)

		if (atOnce) {
			writeQueuedChanges()
		}
	}
}

// The root's row of a photo as its latest change leaves it, waiting or not.
function latestRow(rootUuid: string, photos: readonly PhotoItem[], uuid: string): PhotoItem | undefined {
	const waiting = queuedChanges.get(rootUuid)?.get(uuid)

	return waiting === undefined ? photos.find(photo => photo.data.uuid === uuid) : (waiting ?? undefined)
}

// A photo removed while its arrival or new name still waits never lands.
function dropQueuedRow(uuid: string): void {
	for (const queued of queuedChanges.values()) {
		if (queued.has(uuid)) {
			queued.set(uuid, null)
		}
	}
}

function flushQueuedChanges(): void {
	clearTimeout(queuedChangesTimer)
	queuedChangesTimer = undefined
	writeQueuedChanges()
}

function writeQueuedChanges(): void {
	const queued = queuedChanges

	queuedChanges = new Map()

	for (const [rootUuid, changes] of queued) {
		const query = cachedQuery(photosListingQueryKey(rootUuid))
		const listing = query?.state.data as PhotosListing | undefined

		if (query === undefined || listing === undefined) {
			continue
		}

		const arrived = [...changes.values()].filter(photo => photo !== null)
		const kept = listing.photos.filter(photo => !changes.has(photo.data.uuid))

		if (arrived.length > 0 || kept.length < listing.photos.length) {
			patchListing(query, { ...listing, photos: arrived.length === 0 ? kept : placePhotos(kept, arrived) })
		}
	}
}

// Directories trashed since the root's last walk that it may sit under. Their trash reaches it only later, so the
// next walk is told to look (listPhotosRecursive).
const trashedDirs = new Map<string, Set<string>>()

function noteTrashedDir(rootUuid: string, dirUuid: string): void {
	const noted = trashedDirs.get(rootUuid)

	if (noted === undefined) {
		trashedDirs.set(rootUuid, new Set([dirUuid]))
	} else {
		noted.add(dirUuid)
	}
}

// Drive events counted in arrival order, and the count each root's latest walk started at: an event
// counted before the walk under way began is already in what that walk reads, so it needs no walk after.
let photosEventSeq = 0
const walkStartSeq = new Map<string, number>()

// The recursive walk (listPhotosRecursive) plus the media predicate and capture-date sort, all in one
// queryFn — a photos listing has exactly one consumer shape (the grid), so there is no separate
// selector layer filtering/sorting on every render the way a multi-mode drive listing would need.
export async function fetchPhotosListing(rootUuid: string): Promise<PhotosListing> {
	const epoch = currentSocketEpoch()
	const flips = new Map<string, boolean>()
	const arrivals = new Map<string, PhotoItem>()
	const trashed = [...(trashedDirs.get(rootUuid) ?? [])]
	// Directories of what arrived meanwhile that the walk didn't return; undefined until it has.
	let unknownDirs: string[] | undefined

	flipsDuringWalks.add(flips)
	arrivalsDuringWalk.set(rootUuid, arrivals)

	const walkSeq = photosEventSeq

	walkStartSeq.set(rootUuid, walkSeq)

	try {
		const { dirs, files } = await (trashed.length === 0
			? sdkApi.listPhotosRecursive(rootUuid)
			: sdkApi.listPhotosRecursive(rootUuid, trashed))

		for (const dirUuid of trashed) {
			trashedDirs.get(rootUuid)?.delete(dirUuid)
		}

		const walked = new Set([rootUuid, ...dirs.map(dir => dir.uuid)])

		if (socketLiveSince(epoch)) {
			readThisSession.add(rootUuid)
			placeArrivalDirs(rootUuid, walked, walkSeq)
		} else {
			readThisSession.delete(rootUuid)
		}

		const photos = files.map(narrowItem).filter(isPhotoCandidate) as PhotoItem[]

		unknownDirs = addArrivals(photos, arrivals, walked).filter(dirUuid => !isKnownOutside(rootUuid, dirUuid))

		return {
			photos: withFavoriteFlips(sortPhotosByCaptureDesc(photos), flips),
			folders: photoFolderPaths(dirs, photos, rootUuid)
		}
	} finally {
		flipsDuringWalks.delete(flips)

		// A later walk of the root, which replaced a cancelled one, reads what arrived during this.
		if (arrivalsDuringWalk.get(rootUuid) === arrivals) {
			arrivalsDuringWalk.delete(rootUuid)

			const query = cachedQuery(photosListingQueryKey(rootUuid))

			if (query !== undefined && arrivals.size > 0 && unknownDirs?.length !== 0) {
				if (unknownDirs === undefined || !readThisSession.has(rootUuid)) {
					invalidateJoiningInFlight(query)
				} else {
					const seq = photosEventSeq

					walkUnlessOutside(sdkApi.isOutsidePhotosRoot(rootUuid, unknownDirs), () => {
						walkUnlessReadSince(query, rootUuid, seq)
					})
				}
			}
		}
	}
}

// Adds the arrivals a walk missed to its photos, and returns the directories of those that sit in none it returned,
// which says nothing about where they are.
function addArrivals(photos: PhotoItem[], arrivals: ReadonlyMap<string, PhotoItem>, dirs: ReadonlySet<string>): string[] {
	if (arrivals.size === 0) {
		return []
	}

	const listed = new Set(photos.map(photo => photo.data.uuid))
	const unknown = new Set<string>()

	for (const photo of arrivals.values()) {
		if (listed.has(photo.data.uuid)) {
			continue
		}

		if (dirs.has(photo.data.parent)) {
			photos.push(photo)
		} else {
			unknown.add(photo.data.parent)
		}
	}

	return [...unknown]
}

// A walk that began after event `seq` already reads what it changed.
function walkUnlessReadSince(query: Query, rootUuid: string, seq: number): void {
	if (query.state.fetchStatus === "idle" || (walkStartSeq.get(rootUuid) ?? -1) < seq) {
		invalidateJoiningInFlight(query)
	}
}

// A check that fails proves nothing either.
function walkUnlessOutside(outsideRoot: Promise<boolean>, walk: () => void): void {
	outsideRoot.then(outside => {
		if (!outside) {
			walk()
		}
	}, walk)
}

// A full recursive walk, and drive socket events already mark the listing stale when something under the
// root changes (invalidatePhotosListing), so a remount or refocus reuses it. Until a walk counts (see
// readThisSession) it refetches like any staleTime-0 query, and a network reconnect always does: events
// may have been missed meanwhile.
const PHOTOS_LISTING_STALE_TIME = 15 * 60 * 1000

// Rows keep their identity whatever comes or goes around them (shareRows): search entries are cached per row.
function sharePhotosListing(prev: unknown, next: unknown): unknown {
	const before = prev as PhotosListing | undefined
	const after = next as PhotosListing

	if (before === undefined) {
		return after
	}

	const photos = shareRows(before.photos, after.photos, photo => photo.data.uuid)
	const folders = replaceEqualDeep(before.folders, after.folders)

	return photos === before.photos && folders === before.folders ? before : { ...after, photos, folders }
}

// Key, walk and freshness in one place, so a read outside the grid (the assistant) reuses the grid's listing.
export function photosListingQueryOptions(rootUuid: string) {
	return {
		queryKey: photosListingQueryKey(rootUuid),
		queryFn: () => fetchPhotosListing(rootUuid),
		staleTime: (query: { queryKey: ReturnType<typeof photosListingQueryKey> }) =>
			readThisSession.has(query.queryKey[2]) ? PHOTOS_LISTING_STALE_TIME : 0,
		structuralSharing: sharePhotosListing
	}
}

// Listed files whose content verdict can change whether they show: a candidate `.ts`, a video an "audio"
// verdict would hide. Taken as a listing is read; a verdict for any other file leaves the listing alone.
let verdictWatched: ReadonlySet<string> = new Set()
let shownVersion = 0
let shownBump: ReturnType<typeof setTimeout> | null = null
const shownChanges = createListenerSet("photos-verdicts")

// One re-read per frame at most, however many verdicts land.
subscribeFileKindVerdicts(uuids => {
	if (shownBump !== null || verdictWatched.size === 0 || (uuids !== null && !uuids.some(uuid => verdictWatched.has(uuid)))) {
		return
	}

	shownBump = setTimeout(() => {
		shownBump = null
		shownVersion++
		shownChanges.emit()
	}, 16)
})

function subscribeShownPhotos(listener: () => void): () => void {
	return shownChanges.subscribe(listener)
}

function shownPhotosVersion(): number {
	return shownVersion
}

// The photos a listing shows under the verdicts known now, in one pass that also notes which of them a
// verdict could still change; the same listing when it shows all it holds.
function shownPhotos(listing: PhotosListing): PhotosListing {
	const watched = new Set<string>()
	const photos = listing.photos.filter(photo => {
		const kind = itemFileKind(photo)

		if (kind === null) {
			return false
		}

		if (kind.ambiguous) {
			watched.add(photo.data.uuid)
		}

		return isPhotoCategory(kind.kind)
	})

	verdictWatched = watched

	return photos.length === listing.photos.length ? listing : { ...listing, photos }
}

// The listing filtered again only when it or a verdict about one of its watched files changes.
let shownCache: { listing: PhotosListing; version: number; shown: PhotosListing } | null = null

function shownPhotosOf(listing: PhotosListing, version: number): PhotosListing {
	if (shownCache?.listing !== listing || shownCache.version !== version) {
		shownCache = { listing, version, shown: shownPhotos(listing) }
	}

	return shownCache.shown
}

// The roots' listings as one: their photos in one capture-time order, merged rather than sorted again (each is
// sorted already), and their directory paths. A single listing is itself.
export function mergePhotosListings(listings: readonly PhotosListing[]): PhotosListing {
	const [first] = listings

	if (listings.length === 1 && first !== undefined) {
		return first
	}

	const folders: Record<string, string> = {}

	for (const listing of listings) {
		Object.assign(folders, listing.folders)
	}

	return {
		photos: mergePhotosByCaptureDesc(listings.map(listing => listing.photos)),
		folders
	}
}

let mergedCache: { listings: readonly PhotosListing[]; merged: PhotosListing } | null = null

function mergedListing(listings: readonly PhotosListing[]): PhotosListing {
	const known = mergedCache

	if (known?.listings.length === listings.length && known.listings.every((listing, index) => listing === listings[index])) {
		return known.merged
	}

	const merged = mergePhotosListings(listings)

	mergedCache = { listings, merged }

	return merged
}

export type PhotosTimeline =
	| { status: "pending" }
	// No root could be listed; `error` is the first root's failure.
	| { status: "error"; error: unknown }
	| { status: "success"; listing: PhotosListing }

export interface PhotosTimelineResult {
	timeline: PhotosTimeline
	// The roots listed: the configured ones minus any another holds (resolved from their chains, only with two roots
	// or more), so no directory is walked twice. Empty until known.
	listedRoots: readonly string[]
	// Roots whose listing failed (others may still have listed); `held` when a listing read earlier still shows.
	failures: readonly PhotosRootFailure[]
	// A root's first listing is still being walked while others already show.
	loadingMore: boolean
	// "paused" while the timeline is pending only because roots with nothing held wait for the network.
	fetchStatus: FetchStatus
	retry: () => void
}

export interface PhotosRootFailure {
	rootUuid: string
	error: unknown
	held: boolean
}

// The roots whose photos are missing from a timeline that shows: failed with nothing held, and not gone (those
// are removed from the library instead).
export function unreadPhotosRootCount(failures: readonly PhotosRootFailure[], isOnline: boolean): number {
	let count = 0

	for (const failure of failures) {
		if (!failure.held && !shouldResetRootOnError(asErrorDTO(failure.error), isOnline)) {
			count++
		}
	}

	return count
}

// Every root's listing (one recursive walk each), merged into the one timeline the grid shows. Pending only until the
// first root has a listing (or every root failed); offline, what is held shows at once, and with nothing held the
// timeline stays pending with fetchStatus "paused" rather than reading as empty. A slow root never holds the others
// back. A late root's photos merge in at their capture positions: the merge orders by capture time with a fixed
// tie-break (mergePhotosByCaptureDesc), so what already shows keeps its order.
export function usePhotosTimeline(roots: readonly string[]): PhotosTimelineResult {
	const chains = useDirectoryRootChains(roots, roots.length > 1)
	// A chain not resolved yet (or waiting for the network) keeps its root: walking a nested root once costs less
	// than holding every listing back, and the merge keeps a photo listed twice once.
	const listedRoots = outermostOfRoots(roots, chains)
	const droppedKey = roots.filter(root => !listedRoots.includes(root)).join(",")
	const results = useQueries({
		queries: listedRoots.map(rootUuid => ({
			...photosListingQueryOptions(rootUuid),
			refetchOnReconnect: "always" as const
		}))
	})

	// A root another one holds is read through that one: its own listing goes.
	useEffect(() => {
		if (droppedKey.length > 0) {
			forgetPhotosListings(droppedKey.split(","))
		}
	}, [droppedKey])

	const version = useSyncExternalStore(subscribeShownPhotos, shownPhotosVersion)
	const listings: PhotosListing[] = []
	const failures: PhotosRootFailure[] = []
	let pending = false
	// A root with nothing held that waits for the network.
	let waiting = false

	for (let index = 0; index < results.length; index++) {
		const result = results[index]
		const rootUuid = listedRoots[index]

		if (result === undefined || rootUuid === undefined) {
			continue
		}

		if (result.data !== undefined) {
			listings.push(result.data)
		}

		if (result.status === "error") {
			failures.push({ rootUuid, error: result.error, held: result.data !== undefined })
		} else if (result.data === undefined) {
			if (result.fetchStatus === "paused") {
				waiting = true
			} else {
				pending = true
			}
		}
	}

	const [firstFailure] = failures
	const timeline: PhotosTimeline =
		listings.length === 0 && (pending || (waiting && firstFailure === undefined))
			? { status: "pending" }
			: listings.length === 0 && firstFailure !== undefined
				? { status: "error", error: firstFailure.error }
				: { status: "success", listing: shownPhotosOf(mergedListing(listings), version) }

	return {
		timeline,
		listedRoots,
		failures,
		loadingMore: pending && listings.length > 0,
		fetchStatus: pending ? "fetching" : waiting ? "paused" : "idle",
		retry: () => {
			for (const result of results) {
				if (result.status === "error") {
					void result.refetch()
				}
			}
		}
	}
}

// Drops these roots' listings from memory and from disk: a listing is a whole recursive walk, and one of a root that
// is no longer read would otherwise stay for as long as the persisted cache keeps anything.
export function forgetPhotosListings(rootUuids: readonly string[]): void {
	for (const rootUuid of rootUuids) {
		readThisSession.delete(rootUuid)
		walkStartSeq.delete(rootUuid)
		queuedChanges.delete(rootUuid)
		trashedDirs.delete(rootUuid)
		arrivalDirs.delete(rootUuid)
		removeQueriesAndPersisted(queryClient, photosListingQueryKey(rootUuid))
	}
}

// forgetPhotosListings for every held listing of a root outside `active`.
export function forgetPhotosListingsExcept(active: ReadonlySet<string>): void {
	const stale: string[] = []

	for (const query of cachedQueriesWithPrefix(PHOTOS_LISTING_KEY_PREFIX)) {
		const rootUuid = query.queryKey[2]

		if (typeof rootUuid === "string" && !active.has(rootUuid)) {
			stale.push(rootUuid)
		}
	}

	forgetPhotosListings(stale)
}

// photosListingQueryUpdate for the listings (of `rootUuids`) that hold one of `touched`: a photo is listed under
// one root only, so the others aren't patched, nor their walks cancelled.
export function photosListingsUpdate(
	rootUuids: readonly string[],
	touched: ReadonlySet<string>,
	updater: (prev: PhotoItem[]) => PhotoItem[]
): void {
	// A row still waiting would replace the patched one later, and one waiting to leave is listed no more.
	flushQueuedChanges()

	for (const rootUuid of rootUuids) {
		const photos = queryClient.getQueryData<PhotosListing>(photosListingQueryKey(rootUuid))?.photos

		if (photos?.some(photo => touched.has(photo.data.uuid)) === true) {
			photosListingQueryUpdate(rootUuid, updater)
		}
	}
}

// Single-key confirm-then-patch, mirroring driveListingQueryUpdate's own shape (features/drive/
// queries/drive.ts) but scoped to one root's photos key (photosListingsUpdate picks the roots a change
// concerns). A cache miss (nobody has viewed this root yet) is left alone; a photos patch is the tail of
// an action taken FROM an already-rendered grid anyway. Unlike drive's patches it still cancels a walk
// under way, whose result may predate the patched change; an active listing walks again at once, as the
// mutation behind the patch has resolved by now, and an inactive one stays marked for its next mount. The
// caller lands the queued changes before it looks at the listing.
export function photosListingQueryUpdate(rootUuid: string, updater: (prev: PhotoItem[]) => PhotoItem[]): void {
	const queryKey = photosListingQueryKey(rootUuid)
	const query = cachedQuery(queryKey)

	if (query?.state.data === undefined) {
		return
	}

	// setQueryData marks the listing fresh, dropping a pending invalidation and the refetch cancelled
	// below; left unrestored, the change behind them would wait out the stale time.
	const walking = query.state.fetchStatus !== "idle"
	const refreshPending = walking || query.state.isInvalidated

	cancelInFlightIfCached(query)
	queryClient.setQueryData<PhotosListing>(
		queryKey,
		prev => (prev === undefined ? prev : { ...prev, photos: updater(prev.photos) }),
		patchDataOptions(rootUuid, query)
	)
	listingWriter.later(query)

	// A queued rewalk already walks again once the cancelled one settles.
	if (walking && query.isActive() && !isReadAgainQueued(query)) {
		void queryClient.invalidateQueries({ queryKey, exact: true })
	} else if (refreshPending) {
		query.invalidate()
	}
}

// A favorite set outside the grid, in Drive or on another device, reaches it through its socket echo: a
// flag flip on a listed photo, never a new row and never a walk, which is why the echo isn't among the
// invalidating events. A listing without the photo, or with the flag already set, is left alone. A walk
// under way gets the flip too (flipsDuringWalks), whether or not the rows it will replace hold the photo.
export function patchPhotosFavorite(item: DriveItem): void {
	// A listing holds photos and candidates only, so no other favorite can concern one.
	if (item.type !== "file" || !isPhotoCandidate(item)) {
		return
	}

	flushQueuedChanges()

	const flip = new Map([[item.data.uuid, item.data.favorited]])

	for (const flips of flipsDuringWalks) {
		flips.set(item.data.uuid, item.data.favorited)
	}

	for (const query of cachedQueriesWithPrefix(PHOTOS_LISTING_KEY_PREFIX)) {
		const listing = query.state.data as PhotosListing | undefined

		if (listing === undefined) {
			continue
		}

		const next = withFavoriteFlips(listing.photos, flip)

		if (next === listing.photos) {
			continue
		}

		// No cancel: the walk under way returns the flip too.
		patchListing(query, { ...listing, photos: next })
	}
}

// What a drive event touched, for deciding whether a photos listing can have changed: every directory
// it landed in or left, and the item itself. The event concerns a listing when the item is the root or
// a photo the listing holds, when any of `dirs` may sit under the root, or when the root may sit under a
// directory that was trashed.
export interface PhotosEventScope {
	dirs: readonly string[]
	item: UuidStr
	// The item is a new file, this one: an own save the preview already spliced in needs nothing (splicePhotoSave).
	arrived?: DriveItem
	// The item is a file whose metadata is now this. Where it sits is not known, only that it stayed there.
	meta?: Extract<FileMeta, { type: "decoded" }>
	// The item is a directory that went to the trash with everything below it.
	trashedDir?: boolean
	// The item is a directory that came back from the trash with everything below it.
	restoredDir?: boolean
}

// Whether a listing that events keep current holds the file.
function inCurrentListing(uuid: string): boolean {
	return cachedQueriesWithPrefix(PHOTOS_LISTING_KEY_PREFIX).some(query => {
		const rootUuid = query.queryKey[2]
		const listing = query.state.data as PhotosListing | undefined

		return (
			typeof rootUuid === "string" &&
			readThisSession.has(rootUuid) &&
			query.state.fetchStatus === "idle" &&
			!query.state.isInvalidated &&
			listing !== undefined &&
			latestRow(rootUuid, listing.photos, uuid) !== undefined
		)
	})
}

// What an event proves is patched into the listing: a photo that arrived in a directory known to hold photos,
// one that left, or one renamed. Anything else refetches the whole recursive walk. Given a scope, a listing is
// skipped only when that is proven harmless; anything unproven invalidates. That trusts a listing read this
// session that is neither mid-walk (the walk may predate the change, so it walks once more after) nor already
// invalidated (a change was missed or is pending). Where a directory sits is read from the listing or the
// worker's dir cache, for an active listing only: an inactive one is just marked stale, which costs nothing
// until it mounts.
export function invalidatePhotosListing(scope: PhotosEventScope | null): void {
	const seq = ++photosEventSeq
	const arrived = scope?.arrived?.type === "file" ? scope.arrived : undefined

	// Without directories the item itself left the tree: trashed, deleted or superseded by a new version.
	const removed = scope?.dirs.length === 0 && scope.meta === undefined

	if (removed) {
		dropQueuedRow(scope.item)
	} else if (arrived === undefined && scope?.meta === undefined) {
		flushQueuedChanges()

		// Only a directory that moved (which has no scope) or came back can bring another one under a root.
		if (scope === null || scope.restoredDir === true) {
			arrivalDirs.clear()
		}
	}

	for (const query of cachedQueriesWithPrefix(PHOTOS_LISTING_KEY_PREFIX)) {
		const queryKey = query.queryKey
		const rootUuid = queryKey[2]
		const listing = queryClient.getQueryData<PhotosListing>(queryKey)
		const photos = listing?.photos

		if (arrived !== undefined && typeof rootUuid === "string") {
			if (isKnownOutside(rootUuid, arrived.data.parent)) {
				continue
			}

			noteArrivalDir(rootUuid, arrived.data.parent, seq)
		}

		// Read at call time: a scope check resolving later may find a walk already under way. An inactive
		// listing is only marked, on the query itself rather than through a filter that scans the cache.
		const invalidate = (): void => {
			if (typeof rootUuid === "string" && scope?.trashedDir !== true) {
				walkUnlessReadSince(query, rootUuid, seq)

				return
			}

			// Even a walk begun since may not see the trash, so another one is told of it.
			if (typeof rootUuid === "string" && scope !== null) {
				noteTrashedDir(rootUuid, scope.item)
			}

			invalidateJoiningInFlight(query)
		}

		if (query.state.fetchStatus !== "idle") {
			const arrivals = typeof rootUuid === "string" ? arrivalsDuringWalk.get(rootUuid) : undefined

			if (arrivals !== undefined && arrived !== undefined) {
				arrivals.set(arrived.data.uuid, arrived)

				continue
			}

			if (scope !== null) {
				arrivals?.delete(scope.item)
			}

			// A name waiting from before must not replace what the walks return.
			if (scope?.meta !== undefined) {
				flushQueuedChanges()
			}

			invalidate()

			continue
		}

		// The echo of this tab's own save, already in the listing: the row it would bring is the one there.
		if (
			scope !== null &&
			arrived !== undefined &&
			photos?.some(photo => photo.data.uuid === scope.item) === true &&
			isOwnSave(scope.item)
		) {
			continue
		}

		if (
			scope === null ||
			typeof rootUuid !== "string" ||
			listing === undefined ||
			photos === undefined ||
			!readThisSession.has(rootUuid) ||
			// Without directories the listing itself holds the whole answer.
			(!query.isActive() && scope.dirs.length > 0) ||
			query.state.isInvalidated
		) {
			invalidate()

			continue
		}

		if (scope.item === rootUuid) {
			invalidate()

			continue
		}

		const listed = photos.find(photo => photo.data.uuid === scope.item)

		if (scope.meta !== undefined) {
			const row = latestRow(rootUuid, photos, scope.item)

			if (row !== undefined) {
				const renamed = withFileMeta(row, scope.meta)

				// The echo of a rename made here changes nothing.
				if (replaceEqualDeep(row.data.meta, scope.meta) !== row.data.meta) {
					queueChange(rootUuid, scope.item, renamed.type === "file" && isPhotoCandidate(renamed) ? renamed : null, true)
				}
			} else if (isPhotoCandidateMeta(scope.item, scope.meta.data) && !inCurrentListing(scope.item)) {
				// It may only now have become a photo, under this root or not. One listed under another root was one already.
				invalidate()
			}

			continue
		}

		// A listed one just leaves the listing, whichever surface removed it; an unlisted one changes nothing.
		if (removed) {
			if (listed !== undefined) {
				queueChange(rootUuid, scope.item, null, true)
			}

			continue
		}

		if (listed !== undefined) {
			invalidate()

			continue
		}

		// A directory the listing names was under the root when it was walked, and one that moves or leaves walks again.
		if (arrived !== undefined && (arrived.data.parent === rootUuid || Object.hasOwn(listing.folders, arrived.data.parent))) {
			queueChange(rootUuid, arrived.data.uuid, arrived, false)

			continue
		}

		const outsideRoot =
			scope.trashedDir === true
				? sdkApi.isOutsidePhotosRoot(rootUuid, [...scope.dirs], scope.item)
				: sdkApi.isOutsidePhotosRoot(rootUuid, [...scope.dirs])

		walkUnlessOutside(outsideRoot, invalidate)
	}
}

// This tab's own save of a listed photo, spliced in where the photo it came from is listed: a new version takes the
// old row's place, an edited copy goes beside it (both keep its capture time). Its echo then finds the row in place
// and walks nothing (invalidatePhotosListing), and the old version's own echo finds nothing to drop.
export function splicePhotoSave(previousUuid: string, item: DriveItem, placement: "replace" | "beside"): void {
	if (item.type !== "file" || !isPhotoCandidate(item)) {
		return
	}

	const saved = item

	// Its echoes can arrive before this and still wait: once they land, a listing that lost the old row lists the new one.
	flushQueuedChanges()

	for (const query of cachedQueriesWithPrefix(PHOTOS_LISTING_KEY_PREFIX)) {
		const rootUuid = query.queryKey[2]
		const listing = query.state.data as PhotosListing | undefined

		if (typeof rootUuid !== "string" || listing?.photos.some(photo => photo.data.uuid === previousUuid) !== true) {
			continue
		}

		photosListingQueryUpdate(rootUuid, prev =>
			prev
				.filter(photo => photo.data.uuid !== saved.data.uuid)
				.flatMap(photo => (photo.data.uuid !== previousUuid ? [photo] : placement === "replace" ? [saved] : [photo, saved]))
		)
	}
}

// A dropped socket may have missed events: mark every listing stale without refetching while the socket
// is down. The next mount, focus or event reads it again, and the scoping above stays off until it has.
export function markPhotosListingStale(): void {
	arrivalDirs.clear()
	void queryClient.invalidateQueries({ queryKey: PHOTOS_LISTING_KEY_PREFIX, refetchType: "none" })
}
