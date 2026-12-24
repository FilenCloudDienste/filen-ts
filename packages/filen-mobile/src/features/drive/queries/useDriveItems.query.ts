import { useRef } from "react"
import { useQuery, type Query, type UseQueryOptions, type UseQueryResult } from "@tanstack/react-query"
import { queryUpdater, preserveArrayIdentity, queryClient, getCachedQuery, type QueryUpdater } from "@/queries/client"
import auth from "@/lib/auth"
import cache from "@/lib/cache"
import { ancestryHits, MAX_ANCESTRY_DEPTH, run, upsertItems } from "@filen/shared"
import {
	type File,
	type Dir,
	type SharedDir,
	SharingRole,
	AnyNormalDir,
	AnyNormalDir_Tags,
	AnyDirWithContext,
	AnySharedDir,
	AnySharedDirWithContext,
	type NormalDirsAndFiles,
	type SharedRootDirsAndFiles,
	NonRootDir_Tags,
	type LinkedDirsAndFiles,
	type DirPublicLink,
	ErrorKind,
	FileMeta_Tags
} from "@filen/sdk-rs"
import { type DrivePath, type DrivePathType, type Linked, type SharedNavContext, DRIVE_PATH_TYPES } from "@/hooks/useDrivePath"
import { linkPasswordState, linkedRootOf } from "@/features/drive/utils"
import { cachedParentOf } from "@/features/drive/clipboard"
import { createReadPatches } from "@/queries/readPatches"
import { DRIVE_ITEMS_QUERY_KEY, shareDriveRows } from "@/queries/driveRowSharing"
import { queryReadSinceSocketReconnect, recordOutsideRead, type OutsideRead } from "@/queries/socketSession"
import { unwrapFileMeta, unwrapDirMeta, unwrappedDirIntoDriveItem, unwrappedFileIntoDriveItem, unwrapParentUuid } from "@/lib/sdkUnwrap"
import { unwrapSdkError } from "@/lib/sdkErrors"
import type { DriveItem } from "@/types"
import offline from "@/features/offline/offline"
import cameraUpload from "@/features/cameraUpload/cameraUpload"
import { listCameraUploadRemote, remoteWalkDropsEntries, type WalkTakeOver } from "@/features/cameraUpload/remoteListing"
import useRemoteListingGapPosition from "@/features/drive/hooks/useRemoteListingGapPosition"
import logger from "@/lib/logger"
import events from "@/lib/events"
import copyActivity from "@/features/drive/copyActivity"
import { cacheLinkedListing } from "@/features/drive/linkedListing"
import { findOwnDirectory } from "@/features/drive/ownDirectory"
import socketCreateBatcher from "@/features/drive/socketCreateBatcher"
import { toSignalOpts } from "@/lib/signals"
import { rawUploadTimestamp } from "@/lib/uploadDate"

export const BASE_QUERY_KEY = DRIVE_ITEMS_QUERY_KEY

/**
 * Thrown when a listing is requested for a provided (non-root) directory uuid
 * that cannot be resolved — neither cached nor found via the SDK by-uuid lookup.
 * Surfacing this (rather than silently falling back to the context root) puts the
 * query into `isError`, so the screen renders an error/empty state under the
 * requested directory's title instead of the wrong root listing.
 */
export class DriveDirectoryNotFoundError extends Error {
	public constructor(uuid: string) {
		super(`Directory not found: ${uuid}`)

		this.name = "DriveDirectoryNotFoundError"
	}
}

// Query keys of linked subdirectory listings that failed for want of their link context, by directory uuid. Only the
// parent's read caches that context, and nothing else lists them again.
const failedLinkedListings = new Map<string, unknown[]>()

events.subscribe("logout", () => {
	failedLinkedListings.clear()
})

export type UseDriveItemsQueryParams = {
	path: Omit<DrivePath, "selectOptions">
}

export type NormalResult = NormalDirsAndFiles & {
	type: "normal"
}

export type LinkedResult = LinkedDirsAndFiles & {
	type: "linked"
	meta: DirPublicLink | null
}

export type SharedResult = {
	dirs: (SharedDir & {
		sharingRole: SharingRole
	})[]
	files: (File & {
		sharingRole: SharingRole
	})[]
	type: "shared"
}

export type SharedRootResult = SharedRootDirsAndFiles & {
	type: "sharedRoot"
}

export type OfflineResult = {
	dirs: DriveItem[]
	files: DriveItem[]
	type: "offline"
}

export type Result = NormalResult | SharedRootResult | SharedResult | OfflineResult | LinkedResult | undefined

type AuthedSdkClient = Awaited<ReturnType<typeof auth.getSdkClients>>["authedSdkClient"]

async function fetchSharedDir(
	pathType: "sharedIn" | "sharedOut",
	params: UseDriveItemsQueryParams,
	authedSdkClient: AuthedSdkClient,
	signal: { signal: AbortSignal } | undefined
): Promise<SharedResult | SharedRootResult> {
	const uuid = params.path.uuid
	const hasUuid = Boolean(uuid && uuid.length > 0)

	// No uuid → list the shared root. A provided uuid is a real shared subdirectory whose SDK share
	// context must be recovered, via a ladder: (1) the `shared` nav payload a fresh session carries in
	// from the parent-listing tap; (2) the in-memory share-context cache; (3) a still-cached DriveItem
	// stamped with its share role. Exhausting all three surfaces as not-found rather than silently
	// listing the shared root under the requested directory's title. Rungs (1) and (3) re-seed the
	// share-context cache so this session's sibling consumers (transfers, offline helpers, dir sizes,
	// parent resolution) resolve the browsed dir without rebuilding it.
	const parent = ((): AnySharedDirWithContext | undefined => {
		if (!hasUuid || !uuid) {
			return undefined
		}

		const navContext: SharedNavContext | undefined = params.path.shared

		if (navContext) {
			const rebuilt = AnySharedDirWithContext.new({
				dir: navContext.kind === "root" ? new AnySharedDir.Root(navContext.dir) : new AnySharedDir.Dir(navContext.dir),
				shareInfo: navContext.kind === "root" ? navContext.dir.sharingRole : navContext.role
			})

			// Fill-only: never clobber a fresher listing-seeded role with the static nav payload.
			if (!cache.directoryUuidToAnySharedDirWithContext.has(uuid)) {
				cache.directoryUuidToAnySharedDirWithContext.set(uuid, rebuilt)
			}

			return rebuilt
		}

		const cachedDir = cache.directoryUuidToAnySharedDirWithContext.get(uuid)

		if (cachedDir) {
			return cachedDir
		}

		const cachedItem = cache.uuidToAnyDriveItem.get(uuid)

		if (cachedItem && cachedItem.type === "sharedRootDirectory") {
			const rebuilt = AnySharedDirWithContext.new({
				dir: new AnySharedDir.Root(cachedItem.data),
				shareInfo: cachedItem.data.sharingRole
			})

			cache.directoryUuidToAnySharedDirWithContext.set(uuid, rebuilt)

			return rebuilt
		}

		if (cachedItem && cachedItem.type === "sharedDirectory" && cachedItem.data.sharingRole) {
			const rebuilt = AnySharedDirWithContext.new({
				dir: new AnySharedDir.Dir(cachedItem.data),
				shareInfo: cachedItem.data.sharingRole
			})

			cache.directoryUuidToAnySharedDirWithContext.set(uuid, rebuilt)

			return rebuilt
		}

		throw new DriveDirectoryNotFoundError(uuid)
	})()

	if (!parent) {
		const result =
			pathType === "sharedIn"
				? await authedSdkClient.listInSharedRoot(signal)
				: await authedSdkClient.listOutShared(undefined, signal)

		return {
			...result,
			type: "sharedRoot"
		}
	}

	const result: SharedResult = {
		dirs: [],
		files: [],
		type: "shared"
	}

	const { dirs, files } = await authedSdkClient.listSharedDir(parent.dir, parent.shareInfo, signal)

	for (const resultDir of dirs) {
		result.dirs.push({
			...resultDir,
			sharingRole: parent.shareInfo
		})
	}

	for (const resultFile of files) {
		result.files.push({
			...resultFile,
			sharingRole: parent.shareInfo
		})
	}

	return result
}

// A miss throws rather than falling back to a root listing.
async function resolveNormalDirByUuid(uuid: string, signal: { signal: AbortSignal } | undefined): Promise<AnyNormalDir> {
	const dir = await findOwnDirectory(uuid, signal)

	if (!dir) {
		throw new DriveDirectoryNotFoundError(uuid)
	}

	return dir
}

export async function fetchData(
	params: UseDriveItemsQueryParams & {
		signal?: AbortSignal
		// Photos only: which walk may be taken over (see listCameraUploadRemote). Omitted, a fresh one starts.
		walkTakeOver?: WalkTakeOver
	}
) {
	if (!params.path.type) {
		return []
	}

	const { authedSdkClient } = await auth.getSdkClients()
	const signal = toSignalOpts(params.signal)

	const result: Result = await (async () => {
		switch (params.path.type) {
			case "drive": {
				const uuid = params.path.uuid

				// No uuid (native-tab nav) or the explicit root uuid → list the user's root. Any other uuid may not be
				// cached (e.g. tapped from a global-search result), so resolve it rather than silently falling back to root.
				const parent =
					!uuid || uuid.length === 0 || uuid === cache.rootUuid
						? new AnyNormalDir.Root(authedSdkClient.root())
						: await resolveNormalDirByUuid(uuid, signal)

				const result = await authedSdkClient.listDir(parent, signal)

				return {
					...result,
					type: "normal"
				} satisfies Result
			}

			case "photos": {
				const config = await cameraUpload.getConfig()

				if (!config.enabled || !config.remoteDir) {
					return {
						dirs: [],
						files: [],
						type: "normal"
					} satisfies Result
				}

				// Shared with camera upload's delta pass, so a pull-to-refresh or reconnect walks the tree
				// once. The with-paths walk drops what it can't place (undecryptable names, duplicates,
				// orphans) and reports each as a scan error, so only a clean walk matches what the plain
				// listing would show; otherwise list plainly (straight away once a root is known to drop).
				const remoteDir = config.remoteDir
				const shared = remoteWalkDropsEntries(remoteDir.inner[0].uuid)
					? null
					: await listCameraUploadRemote({
							remoteDir,
							signal: params.signal,
							...params.walkTakeOver
						})
				const { dirs: resultDirs, files } =
					shared && shared.scanErrors.length === 0
						? {
								dirs: shared.listing.dirs.map(entry => entry.dir),
								files: shared.listing.files.map(entry => entry.file)
							}
						: await authedSdkClient.listDirRecursive(new AnyDirWithContext.Normal(remoteDir), undefined, signal)
				const dirs: Dir[] = []

				for (const resultDir of resultDirs) {
					if (resultDir.tag !== NonRootDir_Tags.Normal) {
						continue
					}

					dirs.push(resultDir.inner[0])
				}

				return {
					dirs,
					files,
					type: "normal"
				} satisfies Result
			}

			case "favorites": {
				const uuid = params.path.uuid

				// No uuid → list the root favorites. A provided uuid is a real subdirectory: list THAT, never
				// silently fall back to the favorites root.
				const result =
					!uuid || uuid.length === 0
						? await authedSdkClient.listFavorites(signal)
						: await authedSdkClient.listDir(await resolveNormalDirByUuid(uuid, signal), signal)

				return {
					...result,
					type: "normal"
				} satisfies Result
			}

			case "recents": {
				const result = await authedSdkClient.listRecents(signal)

				return {
					...result,
					type: "normal"
				} satisfies Result
			}

			case "sharedIn": {
				return fetchSharedDir("sharedIn", params, authedSdkClient, signal)
			}

			case "sharedOut": {
				return fetchSharedDir("sharedOut", params, authedSdkClient, signal)
			}

			case "trash": {
				const result = await authedSdkClient.listTrash(signal)

				return {
					...result,
					type: "normal"
				} satisfies Result
			}

			case "links": {
				const uuid = params.path.uuid

				// No uuid → list the root linked items. A provided uuid is a real subdirectory: list THAT, never
				// silently fall back to the links root.
				const result =
					!uuid || uuid.length === 0
						? await authedSdkClient.listLinkedItems(signal)
						: await authedSdkClient.listDir(await resolveNormalDirByUuid(uuid, signal), signal)

				return {
					...result,
					type: "normal"
				} satisfies Result
			}

			case "offline": {
				const uuid = params.path.uuid
				const hasUuid = Boolean(uuid && uuid.length > 0)

				// Resolution rides the offline index itself (fully local), so a fresh offline
				// session can browse nested stored directories without a cached SDK context. A
				// provided uuid absent from the index surfaces as not-found — never the wrong root
				// listing. No uuid → the offline root (its files + the top-level directories).
				if (hasUuid && uuid) {
					if (!(await offline.hasIndexedDirectory(uuid))) {
						throw new DriveDirectoryNotFoundError(uuid)
					}

					const offlineDirectories = await offline.listDirectories({ kind: "uuid", uuid })

					return {
						dirs: offlineDirectories.directories.map(({ item }) => item),
						files: offlineDirectories.files.map(({ item }) => item),
						type: "offline" as const
					}
				}

				const [offlineFiles, offlineDirectories] = await Promise.all([offline.listFiles(), offline.listDirectories(undefined)])

				return {
					dirs: offlineDirectories.directories.map(({ item }) => item),
					files: offlineFiles.map(({ item }) => item),
					type: "offline" as const
				}
			}

			case "linked": {
				if (!params.path.linked) {
					return {
						dirs: [],
						files: [],
						type: "linked",
						meta: null
					} satisfies Result
				}

				const linkedUuid = params.path.uuid

				const parent = (() => {
					// No uuid → the public link's root listing (resolved below via the
					// link info). A provided uuid is a real subdirectory of the link;
					// resolving it requires its cached linked context, so a cache miss
					// must surface as not-found rather than silently listing the link
					// root under the requested directory's title.
					if (!linkedUuid || linkedUuid.length === 0) {
						return null
					}

					const cachedDir = cache.directoryUuidToAnyLinkedDirWithMeta.get(linkedUuid)

					if (cachedDir) {
						return cachedDir
					}

					failedLinkedListings.set(linkedUuid, driveItemsQueryKey({ path: params.path }))

					throw new DriveDirectoryNotFoundError(linkedUuid)
				})()

				if (!parent) {
					const info = await authedSdkClient.getDirPublicLinkInfo(params.path.linked.uuid, params.path.linked.key, signal)
					const linkedRoot = linkedRootOf(info, params.path.linked.password)
					const meta = linkedRoot.meta

					cache.linkedRootByLinkUuid.set(params.path.linked.uuid, linkedRoot)

					const result = await run(async () => {
						return authedSdkClient.listLinkedDir(linkedRoot.dir, meta, undefined, signal)
					})

					if (!result.success) {
						const unwrappedSdkError = unwrapSdkError(result.error)

						if (unwrappedSdkError?.kind() === ErrorKind.WrongPassword) {
							return {
								dirs: [],
								files: [],
								type: "linked",
								meta: null
							} satisfies Result
						}

						throw result.error
					}

					return {
						...result.data,
						type: "linked",
						meta
					} satisfies Result
				}

				const meta = {
					...parent.meta,
					password: linkPasswordState(params.path.linked?.password, parent.meta.password)
				}

				const result = await authedSdkClient.listLinkedDir(parent.dir, meta, undefined, signal)

				return {
					...result,
					type: "linked",
					meta
				} satisfies Result
			}

			default: {
				return undefined
			}
		}
	})()

	if (!result) {
		return []
	}

	const items: DriveItem[] = []

	switch (result.type) {
		case "normal": {
			// Photos and recents hide directories from the rendered list, but their
			// subdirectories still need to be CACHED — otherwise downstream consumers
			// (e.g. photo bulk "make available offline") can't resolve a parent dir by
			// uuid and silently no-op. So we always unwrap + populate the cache maps,
			// and only suppress the DISPLAY push for photos/recents.
			const skipDisplay = params.path.type === "photos" || params.path.type === "recents"

			for (const resultDir of result.dirs) {
				const driveItem = unwrappedDirIntoDriveItem(unwrapDirMeta(resultDir))

				if (!skipDisplay) {
					items.push(driveItem)
				}

				cache.cacheNewNormalDir(resultDir, driveItem)
			}

			for (const resultFile of result.files) {
				const driveItem = unwrappedFileIntoDriveItem(unwrapFileMeta(resultFile))

				items.push(driveItem)

				cache.cacheNewFile(resultFile, driveItem)
			}

			break
		}

		case "shared": {
			const sharedOut = params.path.type === "sharedOut"

			for (const resultDir of result.dirs) {
				const driveItem = unwrappedDirIntoDriveItem(unwrapDirMeta(resultDir))

				items.push(driveItem)

				cache.cacheNewSharedDir(resultDir, driveItem, { sharedOut })
			}

			for (const resultFile of result.files) {
				const driveItem = unwrappedFileIntoDriveItem(unwrapFileMeta(resultFile))

				items.push(driveItem)

				cache.cacheNewSharedFile(resultFile, driveItem, { sharedOut })
			}

			break
		}

		case "sharedRoot": {
			for (const resultDir of result.dirs) {
				const driveItem = unwrappedDirIntoDriveItem(unwrapDirMeta(resultDir))

				items.push(driveItem)

				cache.cacheNewSharedRootDir(resultDir, driveItem)
			}

			for (const resultFile of result.files) {
				const driveItem = unwrappedFileIntoDriveItem(unwrapFileMeta(resultFile))

				items.push(driveItem)

				cache.cacheDriveItemReference(driveItem)
			}

			break
		}

		case "offline": {
			// Offline items are already DriveItems — no unwrap/rewrap needed.
			for (const driveItem of result.dirs) {
				items.push(driveItem)

				cache.cacheDriveItemReference(driveItem)
			}

			for (const driveItem of result.files) {
				items.push(driveItem)

				cache.cacheDriveItemReference(driveItem)
			}

			break
		}

		case "linked": {
			return cacheLinkedListing(result)
		}
	}

	return items
}

const listingReadPatches = createReadPatches<Awaited<ReturnType<typeof fetchData>>>()

// When a patch last reached a Photos listing, also one that found nothing to change in it, or a change that may
// concern it was left out.
let photosPatchedAt = 0

// The walk a read of the Photos grid may take over: one started after `since` and after the grid's last patch or read,
// as an upload or a trash since would be reverted. None for a grid without data, which takes no patches that would tell,
// or for one marked stale: a change it missed may be newer than the walk.
function photosWalkTakeOver(params: UseDriveItemsQueryParams, since: number): WalkTakeOver | undefined {
	const state = queryClient.getQueryState<Awaited<ReturnType<typeof fetchData>>>(driveItemsQueryKey(params))

	if (params.path.type !== "photos" || state?.data === undefined || state.isInvalidated) {
		return undefined
	}

	return {
		since,
		startedAfter: Math.max(state.dataUpdatedAt, photosPatchedAt)
	}
}

// The read behind every listing query: what lands on the listing meanwhile (an upload, a trash, a socket event) stays
// on top of the server's snapshot (see createReadPatches).
async function readListing(params: Parameters<typeof fetchData>[0]): Promise<Awaited<ReturnType<typeof fetchData>>> {
	const queryKey = driveItemsQueryKey({ path: params.path })
	const { snapshot, patched } = await listingReadPatches.read(queryKey, () => fetchData(params))
	const items = preserveArrayIdentity(snapshot, patched)

	// Reading the snapshot cached its older rows over the patched ones.
	if (items !== snapshot) {
		cacheIntroducedRows(params, snapshot, items)
	}

	const held = queryClient.getQueryState<Awaited<ReturnType<typeof fetchData>>>(queryKey)?.data

	return held === undefined || params.path.type === "linked" ? items : keepHeldRows(params, held, items)
}

// The query keeps the held row of each unchanged item (see shareDriveRows). Done here already, so the caches the read
// filled with its equal rows go back to the held ones: a listing's rows are not in memory twice.
function keepHeldRows(params: UseDriveItemsQueryParams, held: DriveItem[], items: DriveItem[]): DriveItem[] {
	const { type } = params.path

	return shareDriveRows(held, items, {
		ignoreOrder: type === "photos",
		onKept: (row, dropped) => {
			if (cache.uuidToAnyDriveItem.get(row.data.uuid) !== dropped) {
				return
			}

			if (type === "offline") {
				cache.cacheDriveItemReference(row)
			} else {
				cache.cacheDriveItem(row, { sharedOut: type === "sharedOut" })
			}
		}
	})
}

// Strips every fetch-only param (selectOptions, the `shared` nav context) out of the persisted query
// key, so keys stay context-free `{ type, uuid }` and byte-compatible with the `{ type, uuid }` keys
// the updaters write. The stripped context still reaches fetchData through the hook's full params —
// see useDriveItemsQuery's queryFn.
function removeVolatileParamsForKey(params: UseDriveItemsQueryParams): UseDriveItemsQueryParams {
	// selectOptions isn't in the param type but can ride along at runtime; `shared` is a real key.
	const path = params.path as Omit<DrivePath, "selectOptions"> & { selectOptions?: unknown }

	if (!("selectOptions" in path) && !("shared" in path)) {
		return params
	}

	const { selectOptions: _selectOptions, shared: _shared, ...rest } = path

	return {
		path: rest
	}
}

// Photos reads its listing once its tab is opened, when camera upload may have walked the tree already. Only that first
// read may take the walk over: a refetch must not return a listing older than its request.
function useListingQueryFn(params: UseDriveItemsQueryParams): (context: { signal: AbortSignal }) => ReturnType<typeof readListing> {
	const remoteListingSince = useRemoteListingGapPosition(params.path.type === "photos")
	const isFirstRead = useRef(true)

	return ({ signal }) => {
		const walkTakeOver = isFirstRead.current ? photosWalkTakeOver(params, remoteListingSince.current) : undefined

		isFirstRead.current = false

		return readListing({
			...params,
			signal,
			walkTakeOver
		})
	}
}

export function useDriveItemsQuery(
	params: UseDriveItemsQueryParams,
	options?: Omit<UseQueryOptions, "queryKey" | "queryFn">
): UseQueryResult<Awaited<ReturnType<typeof fetchData>>, Error> {
	const queryFn = useListingQueryFn(params)

	// The offline branch of fetchData reads only from the local offline.* store
	// and never touches the network — it must not be paused by TanStack's
	// "offlineFirst" gating. All other path types use the global default.
	const query = useQuery({
		...(params.path.type === "offline" ? { networkMode: "always" as const } : undefined),
		...(params.path.type === "linked" && params.path.uuid === null ? { refetchOnMount: linkedRootRefetchOnMount } : undefined),
		...options,
		// The key must stay context-free + byte-compatible with the `{ type, uuid }` keys the updaters
		// write, so it drops every fetch-only param; fetchData, by contrast, gets the FULL params
		// (notably the `shared` nav context) — feeding it the stripped params would silently never
		// deliver them, so the two intentionally diverge.
		queryKey: driveItemsQueryKey(params),
		queryFn
	})

	return query as UseQueryResult<Awaited<ReturnType<typeof fetchData>>, Error>
}

export function driveItemsQueryKey(params: UseDriveItemsQueryParams): unknown[] {
	return [BASE_QUERY_KEY, removeVolatileParamsForKey(params)]
}

// The listing path a drive-items query was keyed by (the inverse of driveItemsQueryKey).
export function driveItemsQueryPath(query: { queryKey: readonly unknown[] }): UseDriveItemsQueryParams["path"] | undefined {
	return (query.queryKey[1] as UseDriveItemsQueryParams | undefined)?.path
}

// Reads a mounted listing again. A read under way over data is replaced: the caller knows it began too early. A first
// one would be joined, so the caller lets it finish before (useRefetchAfterSocketGap). Photos may take over a walk
// started after `remoteListingSince` (see photosWalkTakeOver); a later refetch may not, whoever starts it.
export async function driveItemsQueryReadAgain(params: UseDriveItemsQueryParams, remoteListingSince: number): Promise<void> {
	const query = getCachedQuery<Awaited<ReturnType<typeof fetchData>>>(driveItemsQueryKey(params))

	if (query === undefined) {
		return
	}

	let takeOver = true

	await query.fetch(
		params.path.type === "photos"
			? {
					...query.options,
					queryFn: ({ signal }) => {
						const walkTakeOver = takeOver ? photosWalkTakeOver(params, remoteListingSince) : undefined

						// The query keeps these options until its observer fetches next.
						takeOver = false

						return readListing({
							...params,
							signal,
							walkTakeOver
						})
					}
				}
			: undefined,
		{ cancelRefetch: true }
	)
}

// How long the screen of a link takes the root listing its opener just read for its own read.
const LINKED_ROOT_FRESH_MS = 5000

function linkedRootRefetchOnMount({ state }: Pick<Query, "state">): false | "always" {
	const age = Date.now() - state.dataUpdatedAt

	return state.status === "success" && !state.isInvalidated && age >= 0 && age < LINKED_ROOT_FRESH_MS ? false : "always"
}

// Opening a public directory link reads its root to check the password: the link's screen shows that read.
export function driveItemsQuerySeedLinkedRoot(linked: Linked, items: DriveItem[], read: OutsideRead): void {
	// Keyed as useDrivePath builds the screen's path: the query hash depends on the order of the properties.
	const queryKey = driveItemsQueryKey({ path: { type: "linked", uuid: null, linked } })

	queryUpdater.set<Awaited<ReturnType<typeof fetchData>>>(queryKey, items)

	const query = getCachedQuery(queryKey)

	if (query !== undefined) {
		recordOutsideRead(query, read)
	}
}

// Whether a listing has been read (holds data). Only read listings are patched.
export function driveItemsQueryIsRead(params: UseDriveItemsQueryParams): boolean {
	return queryClient.getQueryState(driveItemsQueryKey(params))?.data !== undefined
}

// A linked directory's link context was just cached: its listing, if it failed for want of one, reads again while
// mounted. Its header offers Save to Cloud Drive only once that listing's fetch status changes.
export function driveItemsQueryRefetchFailedLinkedListing(uuid: string): void {
	const queryKey = failedLinkedListings.get(uuid)

	if (queryKey === undefined) {
		return
	}

	failedLinkedListings.delete(uuid)

	invalidateListingActive(queryKey, "linked listing refetch after its link context was cached failed")
}

// Marks one listing stale and refetches it only if mounted.
function invalidateListingActive(queryKey: unknown[], message: string): void {
	queryClient
		.invalidateQueries({
			queryKey,
			exact: true,
			refetchType: "active"
		})
		.catch(err => {
			logger.error("drive", message, { error: err })
		})
}

// Whether the cache already holds the uuid under this item's type, with every derived view that
// re-caching the row would write.
function isCachedAsType(item: DriveItem, offlineListing: boolean): boolean {
	const cached = cache.uuidToAnyDriveItem.get(item.data.uuid)

	if (cached === undefined || cached.type !== item.type) {
		return false
	}

	if (offlineListing) {
		return true
	}

	switch (item.type) {
		case "file": {
			return cache.fileUuidToNormalFile.has(item.data.uuid)
		}

		case "directory": {
			return cache.directoryUuidToAnyNormalDir.has(item.data.uuid)
		}

		case "sharedDirectory": {
			return !item.data.sharingRole || cache.directoryUuidToAnySharedDirWithContext.has(item.data.uuid)
		}

		case "sharedRootDirectory": {
			return cache.directoryUuidToAnySharedDirWithContext.has(item.data.uuid)
		}

		default: {
			return true
		}
	}
}

// Keeps the caches in sync with a patched listing: rows the patch introduced are cached exactly as fetchData
// caches them (cacheDriveItem derives every cache the item's type allows).
// An unchanged row is re-cached only when the cache lacks it or a view it derives (forgetItem, or a
// uuid-only reference from another listing) or holds it under another item type (e.g. a sharedOut
// write). Otherwise it can be older than the cache entry, because a listing no patch of a change
// reached keeps the row it had, and would roll it back.
// Offline listings stay reference-only: their items are index copies that must not overwrite fresher
// fetch-derived dir views.
function cacheIntroducedRows(params: UseDriveItemsQueryParams, currentData: DriveItem[], next: DriveItem[]): void {
	const offlineListing = params.path.type === "offline"
	const min = Math.min(next.length, currentData.length)
	let prefix = 0

	// Rows before the first mismatch are the references the listing already held.
	while (prefix < min && next[prefix] === currentData[prefix]) {
		prefix++
	}

	// The rest of the old listing, built only when a filter or map broke the prefix.
	let kept: Set<DriveItem> | undefined = undefined

	if (prefix < currentData.length && prefix < next.length) {
		kept = new Set<DriveItem>()

		for (let i = prefix; i < currentData.length; i++) {
			const item = currentData[i]

			if (item !== undefined) {
				kept.add(item)
			}
		}
	}

	for (let i = 0; i < next.length; i++) {
		const item = next[i]

		if (item === undefined || ((i < prefix || kept?.has(item)) && isCachedAsType(item, offlineListing))) {
			continue
		}

		if (offlineListing) {
			cache.cacheDriveItemReference(item)
		} else {
			cache.cacheDriveItem(item)
		}
	}
}

function updateListing(
	params: UseDriveItemsQueryParams,
	updater: QueryUpdater<Awaited<ReturnType<typeof fetchData>>>,
	cacheNext: boolean
): void {
	const queryKey = driveItemsQueryKey(params)

	listingReadPatches.record(queryKey, updater)

	if (params.path.type === "photos") {
		photosPatchedAt = Date.now()
	}

	const currentData = queryClient.getQueryState<Awaited<ReturnType<typeof fetchData>>>(queryKey)?.data

	// Socket events and local writes alike patch only a listing that was read. One nobody has read stays
	// unread: made from the rows a patch adds it would show as the directory's whole content until its
	// read, and every copy, directory upload or remote create would leave such a row behind in memory
	// and SQLite (driveItemsQueryUpdateGlobal alone fans out to twenty keys). A pending first read lands
	// the server's state and this patch on top (readListing).
	if (currentData === undefined) {
		return
	}

	const next = preserveArrayIdentity(currentData, typeof updater === "function" ? updater(currentData) : updater)

	// An updater that changed nothing (a removal or map over a listing without the item, the common case
	// for the global fan-out) writes nothing: no cache pass, no notify, no persist.
	if (next === currentData) {
		return
	}

	// A bulk upsert whose caller cached its own delta skips the pass.
	if (cacheNext) {
		cacheIntroducedRows(params, currentData, next)
	}

	queryUpdater.set<Awaited<ReturnType<typeof fetchData>>>(queryKey, next)
}

export function driveItemsQueryUpdate({
	updater,
	params
}: {
	params: Parameters<typeof fetchData>[0]
} & {
	updater: QueryUpdater<Awaited<ReturnType<typeof fetchData>>>
}): void {
	updateListing(params, updater, true)
}

// Whether `uuid` names the own drive root: null, or the root's uuid.
function isDriveRootUuid(uuid: string | null): boolean {
	return uuid === null || (cache.rootUuid !== null && uuid === cache.rootUuid)
}

// A normal parent's listing keys. The root's listing is observed under either `uuid: rootUuid` or `uuid: null`
// depending on entry path, so both are returned for it. Any other directory can also be browsed from the
// Favorites or Links root, whose `{ uuid }` listings list that same directory (fetchData's listDir), so they
// take the same patch. Its sharedOut listing holds share-stamped rows a normal row can't stand in for (see
// updateSharedOutListing).
function normalParentListings(parentUuid: string): UseDriveItemsQueryParams[] {
	if (isDriveRootUuid(parentUuid)) {
		return [{ path: { type: "drive", uuid: parentUuid } }, { path: { type: "drive", uuid: null } }]
	}

	return [
		{ path: { type: "drive", uuid: parentUuid } },
		{ path: { type: "favorites", uuid: parentUuid } },
		{ path: { type: "links", uuid: parentUuid } }
	]
}

// The role a shared-out listing was read with, as its rows hold it. An empty one has it in the share context, which a
// read caches before it asks the server.
function sharedOutRole(rows: DriveItem[], parentUuid: string): SharingRole | undefined {
	for (const row of rows) {
		if ((row.type === "sharedFile" || row.type === "sharedDirectory") && row.data.sharingRole) {
			return row.data.sharingRole
		}
	}

	return cache.directoryUuidToAnySharedDirWithContext.get(parentUuid)?.shareInfo
}

// An own item as the shared-out listing of its parent returns it, which knows neither favorites nor stable ids. What
// the row needs besides the caches of the own item is cached too.
function sharedOutRow(item: Extract<DriveItem, { type: "file" | "directory" }>, sharingRole: SharingRole): DriveItem {
	if (item.type === "file") {
		// A copy's files are left uncached under a listing nobody read in the drive.
		if (!cache.uuidToAnyDriveItem.has(item.data.uuid)) {
			cache.cacheDriveItem(item)
		}

		return unwrappedFileIntoDriveItem(unwrapFileMeta({ ...item.data, favorited: false, stableUuid: undefined, sharingRole }))
	}

	const { uuid, parent, color, timestamp, meta } = item.data
	const dir: SharedDir & { sharingRole: SharingRole } = {
		inner: { uuid, parent, color, timestamp, meta, favorited: false },
		sharedTag: true,
		sharingRole
	}

	cache.directoryUuidToAnySharedDirWithContext.set(
		uuid,
		AnySharedDirWithContext.new({ dir: new AnySharedDir.Dir(dir), shareInfo: sharingRole })
	)

	return unwrappedDirIntoDriveItem(unwrapDirMeta(dir))
}

// The shared-out listing of an own directory takes the same patches: whatever is created in, uploaded, moved or restored
// from the trash to a shared directory is shared by the client that does it, so a new item only needs the role this
// listing was read with.
function updateSharedOutListing(parentUuid: string, updater: QueryUpdater<Awaited<ReturnType<typeof fetchData>>>): void {
	if (isDriveRootUuid(parentUuid)) {
		return
	}

	updateListing(
		{ path: { type: "sharedOut", uuid: parentUuid } },
		prev => {
			const next = typeof updater === "function" ? updater(prev) : updater

			if (!next.some(row => row.type === "file" || row.type === "directory")) {
				return next
			}

			const listed = new Set(prev)
			const role = sharedOutRole(prev, parentUuid)

			return next.flatMap(row => {
				if ((row.type !== "file" && row.type !== "directory") || listed.has(row)) {
					return row
				}

				return role ? sharedOutRow(row, role) : []
			})
		},
		false
	)
}

/**
 * Patch the drive listing for a parent that's known to be a normal directory
 * (own / non-shared). Handles the root special case: the drive-root view can be
 * keyed either by `uuid: rootUuid` (deep-link or startScreen) or `uuid: null`
 * (native-tab nav lands at `/tabs/drive/` with no segment). Optimistic adds at
 * root must hit BOTH keys or the listing won't refresh until pull-to-refresh.
 *
 * Use from upload completion, createDirectory, restore, move-destination, and
 * the socket FileNew / FolderSubCreated / FileMove / FolderMove handlers.
 *
 * `sharedOut: false` leaves the parent's shared-out listing alone: a restored file version is in no share, unlike
 * anything else added to a shared directory.
 */
export function driveItemsQueryUpdateForNormalParent({
	parentUuid,
	updater,
	sharedOut = true
}: {
	parentUuid: string
	updater: QueryUpdater<Awaited<ReturnType<typeof fetchData>>>
	sharedOut?: boolean
}): void {
	for (const params of normalParentListings(parentUuid)) {
		driveItemsQueryUpdate({
			params,
			updater
		})
	}

	if (sharedOut) {
		updateSharedOutListing(parentUuid, updater)
	}
}

// Whether a normal parent's listing was read, under either root key.
export function driveItemsQueryIsReadForNormalParent(parentUuid: string): boolean {
	return normalParentListings(parentUuid).some(driveItemsQueryIsRead)
}

export type FileInNormalParent = {
	// The lineage's current version in the directory.
	lineage: DriveItem | undefined
	// Without it, a file of another lineage now holding its name (Filen names are case-insensitive): the
	// lineage was replaced, and a save under that name would be a version of the other file.
	sameName: DriveItem | undefined
}

// A normal parent's held listing as of now, under either root key: as it is when its read began after the socket last
// reconnected, refetched otherwise (its screen gets the fresh rows too; a read under way is joined). Undefined when
// nothing holds one.
async function readHeldNormalParent(parentUuid: string): Promise<DriveItem[] | undefined> {
	// A new version the socket announced lands in its listing up to a batch window later: written first, so a
	// cached listing never shows the version before it.
	socketCreateBatcher.flushNow()

	for (const params of normalParentListings(parentUuid)) {
		const queryKey = driveItemsQueryKey(params)
		const query = getCachedQuery<Awaited<ReturnType<typeof fetchData>>>(queryKey)

		if (query?.state.data === undefined) {
			continue
		}

		if (queryReadSinceSocketReconnect(query)) {
			if (query.state.fetchStatus !== "fetching") {
				return query.state.data
			}
		} else if (query.state.fetchStatus === "fetching") {
			// Begun before the reconnect: it may miss a version saved since, so a new read replaces it. The
			// cancel is silent, so whoever awaited the old read gets the new one's result, not stale data.
			return query.fetch(undefined, { cancelRefetch: true })
		}

		// Joins a read begun since the reconnect rather than starting another.
		return queryClient.fetchQuery({
			queryKey,
			queryFn: ({ signal }) =>
				readListing({
					...params,
					signal
				}),
			staleTime: 0
		})
	}

	return undefined
}

// What an own directory holds as of now, from at most one read of it: its held listing (see readHeldNormalParent), else
// a bare listing, which no query keeps.
export async function driveItemsQueryReadNormalParent(parentUuid: string): Promise<DriveItem[]> {
	return (await readHeldNormalParent(parentUuid)) ?? fetchData({ path: { type: "drive", uuid: parentUuid } })
}

// The current version of a file lineage in an own directory, from at most one read of that directory: its held
// listing, else a bare listing of which only the matches are unwrapped and cached. The SDK's JS surface has no
// by-lineage lookup (v3/file/stable), and getFileOptional of a superseded uuid answers that archived version with
// nothing marking it archived, so one directory read is the cheapest way to see a newer version or a replacement.
export async function driveItemsQueryFindFileInNormalParent(
	parentUuid: string,
	stableUuid: string,
	name: string | undefined
): Promise<FileInNormalParent> {
	const lowerName = name?.toLowerCase()
	const find = (items: DriveItem[]): FileInNormalParent => {
		const lineage = items.find(item => item.type === "file" && item.data.stableUuid === stableUuid)

		return {
			lineage,
			sameName:
				lineage !== undefined || lowerName === undefined
					? undefined
					: items.find(item => item.type === "file" && item.data.decryptedMeta?.name.toLowerCase() === lowerName)
		}
	}
	const held = await readHeldNormalParent(parentUuid)

	if (held !== undefined) {
		return find(held)
	}

	const { authedSdkClient } = await auth.getSdkClients()
	const dir = isDriveRootUuid(parentUuid)
		? new AnyNormalDir.Root(authedSdkClient.root())
		: cache.directoryUuidToAnyNormalDir.get(parentUuid)

	if (dir === undefined) {
		return find(await fetchData({ path: { type: "drive", uuid: parentUuid } }))
	}

	const { files } = await authedSdkClient.listDir(dir)
	const unwrapped = (file: File | undefined): DriveItem | undefined => {
		if (file === undefined) {
			return undefined
		}

		const item = unwrappedFileIntoDriveItem(unwrapFileMeta(file))

		cache.cacheNewFile(file, item)

		return item
	}
	const lineage = files.find(entry => entry.stableUuid === stableUuid)

	return {
		lineage: unwrapped(lineage),
		sameName:
			lineage !== undefined || lowerName === undefined
				? undefined
				: unwrapped(
						files.find(
							entry => entry.meta.tag === FileMeta_Tags.Decoded && entry.meta.inner[0].name.toLowerCase() === lowerName
						)
					)
	}
}

// Upsert many items into one normal parent's listing in a single write. The caller caches the items
// itself; the listing's existing rows are not re-cached.
export function driveItemsQueryUpsertManyForNormalParent({ parentUuid, items }: { parentUuid: string; items: readonly DriveItem[] }): void {
	const updater = (prev: DriveItem[]) => upsertItems(prev, items)

	for (const params of normalParentListings(parentUuid)) {
		updateListing(params, updater, false)
	}

	updateSharedOutListing(parentUuid, updater)
}

export function driveItemsQueryUpdateGlobal({
	updater,
	parentUuid
}: {
	updater: QueryUpdater<Awaited<ReturnType<typeof fetchData>>>
	parentUuid: string
}): void {
	for (const pathType of DRIVE_PATH_TYPES) {
		if (parentUuid) {
			driveItemsQueryUpdate({
				params: {
					path: {
						type: pathType,
						uuid: parentUuid
					}
				},
				updater
			})
		}

		driveItemsQueryUpdate({
			params: {
				path: {
					type: pathType,
					uuid: null
				}
			},
			updater
		})
	}

	driveItemsQueryUpdateForPhotos({ updater })
}

// Walks the cached directory tree up from `uuid`: whether it reaches `ancestorUuid`, `uuid` itself included. The walk
// ends at an uncached directory. `memo` keeps each walked directory's answer for later walks toward the same ancestor.
function cachedAncestryReaches(uuid: string, ancestorUuid: string, memo?: Map<string, boolean>): boolean {
	const walked: string[] = []
	let current: string | null = uuid
	let result = false
	let guard = 0

	while (current && guard++ < MAX_ANCESTRY_DEPTH) {
		const known = memo?.get(current)

		if (known !== undefined) {
			result = known

			break
		}

		if (current === ancestorUuid) {
			result = true

			break
		}

		walked.push(current)

		const dir = cache.getNormalDir(current)

		if (!dir) {
			break
		}

		const next = unwrapParentUuid(dir.parent)

		current = next && next !== current ? next : null
	}

	if (memo) {
		for (const walkedUuid of walked) {
			memo.set(walkedUuid, result)
		}
	}

	return result
}

type AncestryRelation = "inside" | "outside" | "unknown"

// Walks the cached directory tree up from `uuid`: "inside" when it is `ancestorUuid` or a descendant,
// "outside" when the walk reaches the drive root without passing it, "unknown" on an uncached ancestor.
function ancestryRelation(uuid: string, ancestorUuid: string): AncestryRelation {
	let current: string | null = uuid
	let guard = 0

	while (current && guard++ < MAX_ANCESTRY_DEPTH) {
		if (current === ancestorUuid) {
			return "inside"
		}

		// The drive root is never in the directory map, so it is recognised by uuid.
		if (cache.rootUuid !== null && current === cache.rootUuid) {
			return "outside"
		}

		const anyDir = cache.directoryUuidToAnyNormalDir.get(current)

		if (!anyDir) {
			return "unknown"
		}

		// Defensive: the map only holds Dir entries; a non-Dir (Root) entry is under no directory.
		if (anyDir.tag !== AnyNormalDir_Tags.Dir) {
			return "outside"
		}

		const next = unwrapParentUuid(anyDir.inner[0].parent)

		if (!next || next === current) {
			return "unknown"
		}

		current = next
	}

	return "unknown"
}

// Whether a directory is known to lie in the camera-upload tree. An uncached ancestor counts as outside.
function isUnderCameraUploadRoot(parentUuid: string, rootUuid: string): boolean {
	return ancestryRelation(parentUuid, rootUuid) === "inside"
}

// Gates the APPEND into the recursive photos query so a file uploaded OUTSIDE the camera-upload subtree is never
// wrongly inserted there (it would otherwise linger until the query next refetches). One left out because its ancestry
// isn't cached may still belong there, so the grid's next read walks afresh.
function reachesPhotos(parentUuid: string, rootUuid: string): boolean {
	const relation = ancestryRelation(parentUuid, rootUuid)

	if (relation === "unknown") {
		photosPatchedAt = Date.now()
	}

	return relation === "inside"
}

type PhotosParams = {
	path: {
		type: "photos"
		uuid: string
	}
}

function photosParams(config: Awaited<ReturnType<typeof cameraUpload.getConfig>>): PhotosParams | null {
	if (!config.remoteDir) {
		return null
	}

	return {
		path: {
			type: "photos",
			uuid: config.remoteDir.inner[0].uuid
		}
	}
}

// Runs `run` with the Photos grid's listing when camera upload has a destination and that listing was read, or is
// being read for the first time: that read then takes the patch (readListing).
// Fire-and-forget: a failed config read is logged under `label`.
function withReadPhotosListing(label: string, run: (params: PhotosParams, rootUuid: string) => void): void {
	cameraUpload
		.getConfig()
		.then(config => {
			const params = photosParams(config)

			if (!params || (!driveItemsQueryIsRead(params) && !listingReadPatches.isReading(driveItemsQueryKey(params)))) {
				return
			}

			run(params, params.path.uuid)
		})
		.catch(err => {
			logger.error("drive", `${label}: failed to get camera upload config`, { error: err })
		})
}

// Upserts new files into the Photos grid in one write and one camera-upload config read, keeping only
// those whose parent lies under the camera-upload root.
export function driveItemsQueryUpsertManyIntoPhotos(entries: readonly { parentUuid: string; item: DriveItem }[]): void {
	if (entries.length === 0) {
		return
	}

	withReadPhotosListing("driveItemsQueryUpsertManyIntoPhotos", (params, rootUuid) => {
		const relations = new Map<string, boolean>()
		const items: DriveItem[] = []

		for (const entry of entries) {
			let inside = relations.get(entry.parentUuid)

			if (inside === undefined) {
				inside = reachesPhotos(entry.parentUuid, rootUuid)

				relations.set(entry.parentUuid, inside)
			}

			if (inside) {
				items.push(entry.item)
			}
		}

		if (items.length === 0) {
			return
		}

		// A row shown in Photos must be in the uuid caches, or a later trash, rename or delete event for
		// it finds nothing to update. The batcher leaves files under unread listings uncached during a
		// copy, so these are cached here.
		for (const item of items) {
			cache.cacheDriveItem(item)
		}

		const uuids = new Set(items.map(item => item.data.uuid))

		updateListing(params, prev => [...prev.filter(item => !uuids.has(item.data.uuid)), ...items], false)
	})
}

// Photos lists files recursively, so a directory leaving the camera-upload tree (trashed, deleted or,
// with `newParentUuid`, moved) takes rows a uuid filter can't see: every photo whose cached ancestry
// passes through it. A move only removes them when the directory wasn't already outside the tree and
// the destination is known to lie outside it. A photo whose ancestry isn't cached stays until the
// grid's next read.
export function driveItemsQueryRemoveDirectoryFromPhotos({
	dirUuid,
	newParentUuid,
	previousParentUuid
}: {
	dirUuid: string
	newParentUuid?: string
	// A move's previous parent, when known.
	previousParentUuid?: string | null
}): void {
	withReadPhotosListing("driveItemsQueryRemoveDirectoryFromPhotos", (params, rootUuid) => {
		if (newParentUuid !== undefined) {
			// It may bring photos into the tree, which only the next read lists.
			if (ancestryRelation(newParentUuid, rootUuid) !== "outside") {
				photosPatchedAt = Date.now()

				return
			}

			// A directory that was outside the tree took no photos out of it: it had none, or it is the
			// camera-upload root or one of its ancestors, and the whole tree went along. One walk up from
			// where it was answers most moves without reading the grid.
			if (previousParentUuid && ancestryRelation(previousParentUuid, rootUuid) === "outside") {
				return
			}
		}

		// Per parent directory: does its cached ancestry pass through dirUuid.
		const underDir = new Map<string, boolean>()
		const isUnderDir = (parentUuid: string): boolean => cachedAncestryReaches(parentUuid, dirUuid, underDir)

		// With where it came from unknown, a moved directory holding the camera-upload root took the root
		// along, photos and all.
		if (newParentUuid !== undefined && isUnderDir(rootUuid)) {
			return
		}

		updateListing(
			params,
			prev =>
				prev.filter(item => {
					const parentUuid = "parent" in item.data ? unwrapParentUuid(item.data.parent) : null

					return !parentUuid || !isUnderDir(parentUuid)
				}),
			false
		)
	})
}

// A directory restored from the trash may bring photos into the camera-upload tree, or the tree itself back, which only
// the grid's next read lists: that one walks afresh.
export function driveItemsQueryRestoreDirectoryToPhotos({ dirUuid, parentUuid }: { dirUuid: string; parentUuid: string }): void {
	withReadPhotosListing("driveItemsQueryRestoreDirectoryToPhotos", (_params, rootUuid) => {
		if (ancestryRelation(parentUuid, rootUuid) !== "outside" || ancestryRelation(rootUuid, dirUuid) !== "outside") {
			photosPatchedAt = Date.now()
		}
	})
}

// A moved file leaves Photos when its new parent is known to lie outside the camera-upload tree and joins it when that
// lies inside. A row already there takes `updater`. One walk up from its previous parent answers most moves without
// reading the grid: a file from outside the tree has no row there.
export function driveItemsQueryMoveFileInPhotos({
	item,
	previousParentUuid,
	updater
}: {
	item: Extract<DriveItem, { type: "file" }>
	// Null when not known.
	previousParentUuid: string | null
	updater: (prev: DriveItem[]) => DriveItem[]
}): void {
	withReadPhotosListing("driveItemsQueryMoveFileInPhotos", (params, rootUuid) => {
		const parentUuid = unwrapParentUuid(item.data.parent)
		const relation = parentUuid === null ? "unknown" : ancestryRelation(parentUuid, rootUuid)

		if (relation !== "inside" && previousParentUuid && ancestryRelation(previousParentUuid, rootUuid) === "outside") {
			if (relation === "unknown") {
				photosPatchedAt = Date.now()
			}

			return
		}

		updateListing(
			params,
			prev => {
				if (relation === "outside") {
					return prev.filter(row => row.data.uuid !== item.data.uuid)
				}

				return relation === "unknown" || prev.some(row => row.data.uuid === item.data.uuid) ? updater(prev) : [...prev, item]
			},
			relation !== "outside"
		)
	})
}

// The virtual roots that list items from anywhere in the own drive.
const DESCENDANT_ROOT_TYPES = ["favorites", "links", "sharedOut"] as const

// A trashed or deleted directory takes its whole subtree out of the Favorites, Links and Shared-out roots,
// while a uuid filter only sees the directory itself: every row whose cached ancestry passes through it is
// removed. A row whose ancestry isn't cached (or a shared-out root row whose own drive view isn't) stays
// until that root's next read, as in Photos: refetching it here would race the server applying the trash
// and could land the row again.
export function driveItemsQueryRemoveDirectoryDescendantsFromRoots(dirUuid: string): void {
	// Per parent directory: whether its cached ancestry passes through dirUuid.
	const inside = new Map<string, boolean>()
	const isInside = (item: DriveItem): boolean => {
		const uuid = item.data.uuid

		if (uuid === dirUuid) {
			return true
		}

		// Shared-out root rows carry no parent; their own drive views may.
		const parent =
			"parent" in item.data
				? item.data.parent
				: (cache.getNormalDir(uuid)?.parent ?? cache.fileUuidToNormalFile.get(uuid)?.parent)
		const parentUuid = parent === undefined ? null : unwrapParentUuid(parent)

		// Unplaceable, or not under a directory (e.g. already in the trash).
		if (!parentUuid) {
			return false
		}

		let result = inside.get(parentUuid)

		if (result === undefined) {
			result = ancestryRelation(parentUuid, dirUuid) === "inside"

			inside.set(parentUuid, result)
		}

		return result
	}

	for (const type of DESCENDANT_ROOT_TYPES) {
		updateListing(
			{
				path: {
					type,
					uuid: null
				}
			},
			prev => prev.filter(item => !isInside(item)),
			false
		)
	}
}

// Optimistically update the recursive photos-grid query. It is a SEPARATE query from any `drive`
// listing — keyed by the camera-upload root (`{ type: "photos", uuid: <remoteDir> }`) and populated by
// listDirRecursive over that whole subtree — so a mutation that should surface in Photos must be
// mirrored here explicitly.
//
// Pass `parentUuid` when APPENDING a newly-created item: the write then only fires if that parent is
// the camera-upload root or a descendant, so a file uploaded elsewhere is never wrongly inserted into
// this recursive query. Omit `parentUuid` for map/filter updaters (e.g. the global updater's metadata/
// trash passes) — those naturally no-op on items not already present in the list.
//
// Fire-and-forget: resolving the camera-upload config is async and a failure just means the grid
// reconciles on its next fetch. No-ops when camera upload has no destination.
export function driveItemsQueryUpdateForPhotos({
	updater,
	parentUuid
}: {
	updater: QueryUpdater<Awaited<ReturnType<typeof fetchData>>>
	parentUuid?: string
}): void {
	cameraUpload
		.getConfig()
		.then(config => {
			const params = photosParams(config)

			if (!params || (parentUuid !== undefined && !reachesPhotos(parentUuid, params.path.uuid))) {
				return
			}

			driveItemsQueryUpdate({
				params,
				updater
			})
		})
		.catch(err => {
			logger.error("drive", "driveItemsQueryUpdateForPhotos: failed to get camera upload config", { error: err })
		})
}

// The server's Recents is its newest 100 files by upload date.
const MAX_RECENTS = 100

function newestRecents(rows: DriveItem[]): DriveItem[] {
	return rows.length > MAX_RECENTS ? [...rows].sort((a, b) => rawUploadTimestamp(b) - rawUploadTimestamp(a)).slice(0, MAX_RECENTS) : rows
}

// Optimistically update the Recents virtual root (`{ type: "recents", uuid: null }`, backed by
// listRecents()). A brand-new file is the most-recent item, so it belongs here alongside its parent's
// `drive` listing — and unlike Photos, Recents is not scoped to a subtree, so ANY new file qualifies
// (no ancestry gate). Do NOT route new files through the global updater instead: that would also append
// them to the favorites / links / sharedIn / sharedOut virtual roots, where an un-favorited, un-shared
// file does not belong.
//
// Deferred while a copy creates items (see copyActivity): one invalidation once none does, at its end or
// once the SDK reports it paused; a refetch only if mounted. Held to what the server lists, so uploads don't
// grow a listing nobody opens.
export function driveItemsQueryUpdateForRecents({
	updater
}: {
	updater: QueryUpdater<Awaited<ReturnType<typeof fetchData>>>
}): void {
	const params: UseDriveItemsQueryParams = {
		path: {
			type: "recents",
			uuid: null
		}
	}

	if (
		copyActivity.deferRecents(() => {
			invalidateListingActive(driveItemsQueryKey(params), "deferred Recents invalidation failed")
		})
	) {
		return
	}

	driveItemsQueryUpdate({
		params,
		updater: prev => newestRecents(typeof updater === "function" ? updater(prev) : updater)
	})
}

// Patch one of the virtual root listings, which are keyed `uuid: null`.
export function driveItemsQueryUpdateRoot(
	type: "trash" | "links" | "favorites" | "sharedIn" | "sharedOut",
	updater: QueryUpdater<Awaited<ReturnType<typeof fetchData>>>
): void {
	driveItemsQueryUpdate({
		params: {
			path: {
				type,
				uuid: null
			}
		},
		updater
	})
}

// A copy below `destinationUuid` (null for the root) whose socket session changed while it ran may
// have missed the create echoes of what it made, nested ones included: every listing of an own directory
// (opened from Drive, Favorites or Links) whose cached ancestry reaches the destination (all of them for the
// root) and, when the destination lies in the camera-upload tree, the Photos grid are marked stale and
// refetched only if mounted. The same goes for a listing whose gap re-read a copy held back. The batcher cached
// every directory the copy made, and an opened directory was cached by its parent's read.
export function driveItemsQueryRefetchAfterSocketGap(destinationUuid: string | null): void {
	const parentUuid = destinationUuid ?? cache.rootUuid
	const wholeDrive = isDriveRootUuid(destinationUuid)
	// Per directory: whether its cached ancestry reaches the destination.
	const reaches = new Map<string, boolean>()

	queryClient
		.invalidateQueries({
			queryKey: [BASE_QUERY_KEY],
			refetchType: "active",
			predicate: query => {
				const path = driveItemsQueryPath(query)

				if (path?.type !== "drive" && ((path?.type !== "favorites" && path?.type !== "links") || path.uuid === null)) {
					return false
				}

				return (
					wholeDrive ||
					(path.uuid !== null && destinationUuid !== null && cachedAncestryReaches(path.uuid, destinationUuid, reaches))
				)
			}
		})
		.catch(err => {
			logger.error("drive", "invalidation after a socket gap failed", { error: err })
		})

	if (parentUuid === null) {
		return
	}

	withReadPhotosListing("driveItemsQueryRefetchAfterSocketGap", (params, rootUuid) => {
		if (reachesPhotos(parentUuid, rootUuid)) {
			invalidateListingActive(driveItemsQueryKey(params), "invalidation after a socket gap failed")
		}
	})
}

// Where a running copy writes: the directories it creates items in (the root as null or by uuid) and the directories it
// created at the top level, whose subtrees fill in as it runs. Nowhere else: it creates every directory it copies anew.
export type CopyWrites = {
	targets: ReadonlySet<string | null>
	createdDirs: ReadonlySet<string>
}

// Whether one of these copies creates items in the listing at `path`, still filling it up.
export function driveItemsQueryCopyWritesListing(path: UseDriveItemsQueryParams["path"], copies: Iterable<CopyWrites>): boolean {
	const { type, uuid } = path

	if (type !== "drive" && ((type !== "photos" && type !== "favorites" && type !== "links") || uuid === null)) {
		return false
	}

	for (const { targets, createdDirs } of copies) {
		for (const target of targets) {
			const targetUuid = target ?? cache.rootUuid

			if (
				type === "photos"
					? uuid !== null && targetUuid !== null && isUnderCameraUploadRoot(targetUuid, uuid)
					: target === uuid || (isDriveRootUuid(target) && isDriveRootUuid(uuid))
			) {
				return true
			}
		}

		if (uuid !== null && createdDirs.size > 0 && ancestryHits(uuid, createdDirs, cachedParentOf) === true) {
			return true
		}
	}

	return false
}

// The roots of the read Photos grids whose camera-upload tree holds `uuid`.
function readPhotosRootsHolding(uuid: string): string[] {
	const roots: string[] = []

	for (const query of queryClient.getQueryCache().getAll()) {
		if (query.queryKey[0] !== BASE_QUERY_KEY || query.state.data === undefined) {
			continue
		}

		const path = driveItemsQueryPath(query)

		if (path?.type === "photos" && path.uuid !== null && isUnderCameraUploadRoot(uuid, path.uuid)) {
			roots.push(path.uuid)
		}
	}

	return roots
}

// Whether the socket-gap refetch below `destinationUuid` (null for the root) reads a listing one of these copies still
// writes into. The root's reads them all. Below another destination, a copy writes into a directory it creates items in
// there, anywhere there when the destination lies in a directory it created, and into the Photos grid of a camera-upload
// tree holding the destination and its target. An uncached ancestry overlaps nothing: the refetch can't reach below it
// either.
export function driveItemsQuerySocketGapReadsCopyWrites(destinationUuid: string | null, copies: Iterable<CopyWrites>): boolean {
	// Per directory: whether its cached ancestry reaches the destination.
	const reaches = new Map<string, boolean>()
	// Read on first need; most destinations lie outside every camera-upload tree.
	let photosRoots: string[] | undefined

	for (const copy of copies) {
		if (destinationUuid === null || destinationUuid === cache.rootUuid) {
			return true
		}

		for (const target of copy.targets) {
			if (target !== null && cachedAncestryReaches(target, destinationUuid, reaches)) {
				return true
			}
		}

		if (copy.createdDirs.size > 0 && ancestryHits(destinationUuid, copy.createdDirs, cachedParentOf) === true) {
			return true
		}

		photosRoots ??= readPhotosRootsHolding(destinationUuid)

		for (const photosRoot of photosRoots) {
			for (const target of copy.targets) {
				if (target !== null && isUnderCameraUploadRoot(target, photosRoot)) {
					return true
				}
			}
		}
	}

	return false
}

// A drive change the socket patches couldn't carry (a malformed event): no listing read before it can be
// trusted as complete, so each one reads again on its next mount (the move/copy pickers otherwise reuse a
// read from the current socket session). Nothing is fetched now.
export function driveItemsQueryMarkAllStale(): void {
	void queryClient.invalidateQueries({
		queryKey: [BASE_QUERY_KEY],
		refetchType: "none"
	})
}

function emptyPhotosListings(): void {
	const isPhotos = (query: Pick<Query, "queryKey">) => driveItemsQueryPath(query)?.type === "photos"

	for (const { queryKey, state } of queryClient.getQueryCache().findAll({ queryKey: [BASE_QUERY_KEY], predicate: isPhotos })) {
		const reading = state.fetchStatus !== "idle"

		// A walk under way would bring the rows back. Cancelling puts its state back at once, so this comes first.
		if (reading) {
			void queryClient.cancelQueries({ queryKey, exact: true })
		}

		// A first read cancelled leaves its screen loading without this.
		if (reading || state.data !== undefined) {
			queryUpdater.set<Awaited<ReturnType<typeof fetchData>>>([...queryKey], [])
		}
	}
}

// The own-drive roots that exist after a delete-all.
const DELETE_ALL_ROOT_TYPES = new Set<DrivePathType>(["drive", "recents", "favorites", "links", "sharedOut", "trash"])

// Everything in the own drive was deleted (remotely or here): every listing reads again on its next mount,
// and the mounted roots read now. A mounted subdirectory is not refetched: it no longer exists, so its read
// would fail and alert. Nor is Photos, whose tab stays mounted and whose directory went too: its listing is emptied.
export function driveItemsQueryInvalidateAfterDeleteAll(): void {
	emptyPhotosListings()
	driveItemsQueryMarkAllStale()

	queryClient
		.refetchQueries({
			queryKey: [BASE_QUERY_KEY],
			type: "active",
			predicate: query => {
				const path = driveItemsQueryPath(query)

				return (
					path !== undefined &&
					path.type !== null &&
					DELETE_ALL_ROOT_TYPES.has(path.type) &&
					(path.uuid === null || (path.type === "drive" && path.uuid === cache.rootUuid))
				)
			}
		})
		.catch(err => {
			logger.error("drive", "root listings refetch after delete-all failed", { error: err })
		})
}

export function driveItemsQueryGet(params: UseDriveItemsQueryParams) {
	return queryUpdater.get<Awaited<ReturnType<typeof fetchData>>>(driveItemsQueryKey(params))
}

export default useDriveItemsQuery
