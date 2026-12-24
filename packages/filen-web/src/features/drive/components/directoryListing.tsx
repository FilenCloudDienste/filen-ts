import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { useTranslation } from "react-i18next"
import { useNavigate } from "@tanstack/react-router"
import { useShallow } from "zustand/shallow"
import { CircleAlertIcon } from "lucide-react"
import {
	resolveEffectiveSort,
	resolveEffectiveViewMode,
	withSortSelection,
	withSortCleared,
	withViewModeSelection,
	setSortPreferences,
	setViewModePreferences,
	setHideHiddenItems,
	isSortableVariant,
	canWriteVariant,
	DEFAULT_SORT_PREFERENCES,
	DEFAULT_VIEW_MODE_PREFERENCES,
	DEFAULT_HIDE_HIDDEN_ITEMS,
	getPerDirectoryKey,
	type DriveVariant,
	type DriveLocation,
	type DriveViewMode
} from "@/features/drive/lib/preferences"
import { dotFilenFilterAppliesTo, hiddenFilterAppliesTo } from "@/features/drive/lib/hiddenItems"
import { isDotFilenSystemDir } from "@/lib/dotFilen"
import { isRootDotFilenItem } from "@/features/drive/lib/dotFilenGuard"
import { movedRowChange } from "@/features/drive/lib/actions"
import { DRIVE_SORT_PARTS, nextSortOrder, type DriveSortBy } from "@/features/drive/lib/sort"
import { driveRouteIdFor, resolveDriveNavigationTarget, splatToUuids } from "@/features/drive/lib/navigate"
import { listboxKeyTargetIsInteractive, openOptionContextMenu } from "@/features/drive/lib/listbox"
import { driveItemMime, isDirectoryItem, type DriveItem } from "@/features/drive/lib/item"
import { driveItemName, type SniffId } from "@filen/shared"
import { openSniffedAudio } from "@/features/drive/lib/openSniffedAudio"
import { log } from "@/lib/log"
import { saveSetting } from "@/lib/saveSetting"
import { needsContentSniff, previewOpenTarget } from "@/features/drive/lib/preview.logic"
import { gateRunsSniffer, SNIFFERS } from "@/features/preview/lib/contentSniff.logic"
import { runContentSniff } from "@/features/preview/lib/contentSniff"
import { previewCacheScope } from "@/features/preview/lib/accessMode"
import { recordContentVerdict } from "@/features/drive/lib/contentVerdicts"
import { selectableForSelectAll } from "@/features/drive/lib/selectionFlags"
import { driveRowKey } from "@/features/drive/lib/rowKey"
import { deriveAudioHandoff, isAudioItem } from "@/features/audio/lib/handoff"
import { audioEngine } from "@/features/audio/lib/audioEngine"
import { narrowToAnyFile } from "@/features/drive/lib/download"
import {
	directoryNameScope,
	driveNamesQueryKey,
	useDirectoryListingQuery,
	useDirectoryNamesQuery,
	useHiddenDotFilenRoot,
	useHideHiddenItemsPreferenceQuery,
	useSortPreferencesQuery,
	useViewModePreferencesQuery
} from "@/features/drive/queries/drive"
import { useDriveStore } from "@/features/drive/store/useDriveStore"
import { queryClient } from "@/queries/client"
import { GRID_INSET, ROW_HEIGHT, TILE_ROW_HEIGHT, TILE_WIDTH } from "@/features/drive/lib/gridLayout"
import { asErrorDTO, isDirectoryGoneError } from "@/lib/sdk/errors"
import { OUTSIDE_OVERLAYS, useAction } from "@/lib/keymap/useAction"
import type { Options } from "react-hotkeys-hook"
import { useBlockedUsers } from "@/features/contacts/hooks/useBlockedUsers"
import {
	canOpenItem,
	driveDeleteKeyTarget,
	driveSelectionActions,
	isDriveActionOfflineGated,
	offersAction,
	type DriveActionDescriptor,
	type DriveActionId
} from "@/features/drive/lib/selectionActions"
import { offlineMarks, useOfflineHas } from "@/features/offline/lib/offlineStore"
import { OfflineDirectoryFallback, OfflineSearchHits } from "@/features/offline/components/driveOfflineFallback"
import type { OfflineListRow } from "@/features/offline/lib/offlineRows"
import { fromOfflineSection } from "@/features/offline/lib/offlineSection"
import { runDriveAction, type DriveActionHandlers } from "@/features/drive/lib/selectionDispatch"
import {
	filterDriveItemsByLocalSearch,
	filterSharedInByBlocked,
	isBlockingListingError,
	isEmptyTrashTriggerVisible,
	isVisibleSharedInItem,
	listingSlideshowSource,
	reconcileSelectedItems,
	resolveListingDisplayItems,
	searchInputScope
} from "@/features/drive/components/directoryListing.logic"
import { useDriveRootUuidQuery } from "@/queries/driveRoot"
import type { SlideshowSource } from "@/features/preview/lib/slideshowTree"
import { Breadcrumb } from "@/features/drive/components/breadcrumb"
import { SortMenu } from "@/features/drive/components/sortMenu"
import { ListColumnHeader } from "@/features/drive/components/listColumnHeader"
import { ViewModeToggle } from "@/features/drive/components/viewModeToggle"
import { EmptyTrashButton } from "@/features/drive/components/emptyTrashButton"
import { NewMenu, UploadContextMenu } from "@/features/drive/components/uploadMenu"
import { UploadDropzone } from "@/features/drive/components/uploadDropzone"
import { BulkActionBar } from "@/features/drive/components/bulkActionBar"
import { DriveDetailsHost } from "@/features/drive/components/detailsPanel"
import { driveDetailsPanel } from "@/features/drive/store/useDriveDetailsPanel"
import { useWindowBarSlot } from "@/features/shell/lib/windowBarSlot"
import { EmptyState } from "@/features/drive/components/emptyState"
import { AllHiddenMessage } from "@/features/drive/components/allHiddenMessage"
import { LoadingState } from "@/components/loadingState"
import { PendingState } from "@/components/pendingState"
import { DriveRow } from "@/features/drive/components/driveRow"
import { DriveTile } from "@/features/drive/components/driveTile"
import { SearchInput } from "@/features/drive/components/searchInput"
import { useDriveSearch } from "@/features/drive/hooks/useDriveSearch"
import { moreThanCount, searchHitNavigationTarget } from "@/features/drive/hooks/useDriveSearch.logic"
import { isSearchConverging } from "@/features/drive/lib/searchStatus.logic"
import { useDriveVirtualizer } from "@/features/drive/hooks/useDriveVirtualizer"
import { ThumbnailRankContext } from "@/features/drive/lib/thumbnailRank"
import { useDriveDirectorySizes } from "@/features/drive/hooks/useDriveDirectorySizes"
import { useDriveListboxCursor } from "@/features/drive/hooks/useDriveListboxCursor"
import { useDriveListboxNav } from "@/features/drive/hooks/useDriveListboxNav"
import { useMarqueeSelection } from "@/features/drive/hooks/useMarqueeSelection"
import { MarqueeRect } from "@/features/drive/components/marqueeRect"
import { useClickAwayDeselect } from "@/features/drive/hooks/useClickAwayDeselect"
import { useDriveDialogHost } from "@/features/drive/hooks/useDriveDialogHost"
import { useDriveClipboard } from "@/features/drive/hooks/useDriveClipboard"
import { useDirectoryDestination } from "@/features/drive/hooks/useDirectoryDestination"
import { useIsOnline } from "@/lib/useIsOnline"
import { Spinner } from "@/components/ui/spinner"
import { EmptyMessage, NoResultsMessage } from "@/components/emptyMessage"
import { DirectoryGoneState, type DirectoryGoneVerdict } from "@/features/drive/components/directoryGoneState"
import { useDirectoryRoute } from "@/features/drive/hooks/useDirectoryRoute"
import { reroutedRoute, subscribeBranchChanges } from "@/features/drive/lib/branchChanges"
import { cachedOwnParents } from "@/features/drive/lib/ownAncestry"
import { cachedItemLocations, ItemLocationContext, showsItemLocation } from "@/features/drive/lib/itemLocation"
import { canDragVariant } from "@/features/drive/lib/dnd.logic"
import { ListingDropSurface } from "@/features/drive/components/listingDropSurface"
import { PendingUploads, PendingUploadsBar } from "@/features/drive/components/pendingUploads"
import { pendingRowCount } from "@/features/drive/lib/pendingUploads.logic"
import { useScrolledAway } from "@/lib/useScrolledAway"
import { useTransfersStore } from "@/features/transfers/store/useTransfersStore"
import { isDesktopApp } from "@/lib/desktop"

// Grid-view inset between the tiles and the pane's edges. A CSS padding on the listbox, not a
// virtualizer padding, because the marquee reads the listbox's computed paddings for its hit math.
const GRID_LISTBOX_STYLE = { padding: GRID_INSET }

const EMPTY_LISTING: DriveItem[] = []
const EMPTY_UUIDS: string[] = []

// Stable identity so a disabled/empty directorySizes read never re-derives the display items — module
// scope, not recreated per render (a fresh `new Map()` every render would bust the memoized derivation).
const EMPTY_DIRECTORY_SIZES: ReadonlyMap<string, number> = new Map()

export interface DirectoryListingProps {
	variant: DriveVariant
	// The full "/drive/$" splat path ("" for root, else a "/"-joined ancestor-uuid chain) — recents/
	// favorites/trash pass "" (they're flat, never nested). The current directory is the last segment.
	splat: string
}

interface ListingOpenOptions {
	items: DriveItem[]
	variant: DriveVariant
	splat: string
	searchActive: boolean
	clearSearch: () => void
	openPreview: (items: DriveItem[], index: number, slideshowSource?: SlideshowSource) => void
	slideshowSource: SlideshowSource | undefined
}

// The open handler, memoized on its inputs: a fresh one each listing render would bust every mounted row's cached menu
// subtree.
function useListingOpen({
	items,
	variant,
	splat,
	searchActive,
	clearSearch,
	openPreview,
	slideshowSource
}: ListingOpenOptions): (index: number) => void {
	const navigate = useNavigate()

	const handOff = (item: DriveItem): void => {
		const handoff = deriveAudioHandoff(items, item.data.uuid, variant === "trash")

		if (handoff) {
			void audioEngine.enqueueAndPlay(handoff.tracks, handoff.startIndex)
		}
	}

	const openSniffed = (item: DriveItem, sniff: SniffId): Promise<void> =>
		openSniffedAudio(item, sniff, {
			read: id =>
				runContentSniff(id, { kind: "file", file: narrowToAnyFile(item) }, crypto.randomUUID(), {
					access: "authed",
					scope: previewCacheScope("authed", undefined),
					signal: new AbortController().signal
				}),
			record: verdict => {
				recordContentVerdict(
					{ uuid: item.data.uuid, name: driveItemName(item), mime: driveItemMime(item), size: item.data.size },
					verdict
				)
			},
			handOff: () => {
				handOff(item)
			},
			openPreview: () => {
				const target = previewOpenTarget(items, item)

				openPreview(target.siblings, target.index, slideshowSource)
			},
			onReadFailed: error => {
				log.warn("drive.open", "the content read before opening failed", error)
			}
		})

	return function handleOpen(index: number) {
		const item = items[index]

		// The same gate the item menu's Open is offered by: a file without a preview, an undecryptable or
		// trashed directory and a trashed audio file all open to nothing.
		if (!item || !canOpenItem(item, variant)) {
			return
		}

		// A file opens the preview overlay; a directory falls through to the navigation path below.
		if (!isDirectoryItem(item)) {
			// Drive-hosted audio hands off to the persistent player instead of the preview overlay: opening
			// one audio file enqueues the folder's audio siblings (in this listing's current sort order,
			// positioned at the opened track) and starts playback. A trashed/undecryptable track stays
			// non-playable, like mobile — canOpenItem already turned those away, and deriveAudioHandoff
			// agrees (audio never opens the overlay, whose pager already excludes it via previewableSiblings).
			if (isAudioItem(item)) {
				// Audio only by its extension's usual meaning (a `.mod` a camcorder wrote as an MPEG program stream): its
				// head is read first, and what it turns out to be opens.
				const sniff = needsContentSniff(item)

				if (sniff !== null && gateRunsSniffer(SNIFFERS[sniff], "file")) {
					void openSniffed(item, sniff)

					return
				}

				handOff(item)

				return
			}

			const target = previewOpenTarget(items, item)

			openPreview(target.siblings, target.index, slideshowSource)

			return
		}

		// A search hit is found via a subtree search rooted at the CURRENT directory, but the hit itself
		// can be anywhere under it — searchHitNavigationTarget rebuilds a fresh, root-relative target
		// from the hit's own uuid (never appended to `splat`); the in-place open below stays unchanged
		// for the normal (non-search) listing.
		const target = searchActive ? searchHitNavigationTarget(item, variant) : resolveDriveNavigationTarget(item, variant, splat)

		if (target) {
			void navigate(target)

			// Old-web parity: opening a directory hit always leaves search (the destination is a normal
			// listing, not another search).
			if (searchActive) {
				clearSearch()
			}
		}
	}
}

// Every drive route (drive.$.tsx, recents/favorites/trash.tsx) renders this one container with its
// own {variant,splat} — the single place the placeholder body is swapped for the real virtualized
// list, so no route needs to change again when it does. The current directory's own uuid is always
// the splat's last segment (null at the root, where the splat is empty).
export function DirectoryListing({ variant, splat }: DirectoryListingProps) {
	const { t } = useTranslation(["drive", "common"])
	const navigate = useNavigate()
	// The full ancestor-uuid chain, current directory last. Also handed to the listing query as the
	// shared variants' cold-worker resolution hint (see fetchSharedListing).
	const pathUuids = splatToUuids(splat)
	const uuid = pathUuids.at(-1) ?? null
	const driveLocation: DriveLocation = { variant, uuid }

	const listingQuery = useDirectoryListingQuery(variant, uuid, pathUuids)
	// What the route names (a deep link, a bookmark or another tab may name a trashed, gone, moved or unshared directory):
	// until it is known, nothing is listed or written; a moved one's route is corrected below. A listing that failed as
	// not there (also under rows a cached listing still shows) has it asked of the server. Shared with me can only tell
	// from that failure: the user's lookups do not reach someone else's directories.
	const listingGone = listingQuery.status === "error" && isDirectoryGoneError(asErrorDTO(listingQuery.error))
	const route = useDirectoryRoute(variant, pathUuids, listingGone)
	const gone: DirectoryGoneVerdict | null =
		route?.kind === "trashed" || route?.kind === "missing" || route?.kind === "unshared"
			? route
			: variant === "sharedIn" && uuid !== null && listingGone
				? { kind: "unavailable" }
				: null
	const routeHeld = route === undefined || route?.kind === "moved"
	// The listing's rows, none while the page shows the route's own state instead: a cached listing may still hold some,
	// which nothing (the selection, its keys, a paste or a drop) may act on unseen.
	const unlisted = routeHeld || gone !== null
	const listedData = unlisted ? undefined : listingQuery.data
	const sortPrefsQuery = useSortPreferencesQuery()
	const viewModePrefsQuery = useViewModePreferencesQuery()
	const hiddenPrefQuery = useHideHiddenItemsPreferenceQuery()
	const isOnline = useIsOnline()
	// Rows on screen, whether from a successful fetch or kept through a failed background refetch (which
	// leaves status "error" with its data, and the listing keeps rendering it). A still-loading or
	// never-loaded listing has none.
	const listingReady = listedData !== undefined
	// New directory / upload make sense in the navigable "drive" variant AND inside an owned nested
	// sharedOut directory (canWriteVariant) — recents/favorites/trash/links/sharedIn/the sharedOut ROOT
	// have no directory to write into, and a still-loading listing has no confirmed uuid to target yet.
	// Shared by NewMenu and UploadDropzone below (both write into the same
	// `uuid`). Offline folds in here too: both write to the SDK, which has nothing to reach while
	// offline.
	const writeDisabled = !canWriteVariant(variant, uuid) || !listingReady || !isOnline
	const windowBarSlot = useWindowBarSlot()
	// Gates the underlying contacts/blocked fetch itself (see useBlockedUsers.ts) — only sharedIn
	// filters by it, so the other 5 variants skip the getContacts/getBlockedContacts worker round trip
	// on every mount and window refocus.
	const blocked = useBlockedUsers(variant === "sharedIn")

	const sortPrefs = sortPrefsQuery.data ?? DEFAULT_SORT_PREFERENCES
	const viewModePrefs = viewModePrefsQuery.data ?? DEFAULT_VIEW_MODE_PREFERENCES
	const effectiveSort = resolveEffectiveSort(sortPrefs, driveLocation)
	const effectiveViewMode = resolveEffectiveViewMode(viewModePrefs, driveLocation)
	// The stored polarity is HIDE (mobile parity); the Display menu below phrases it as SHOW, and this
	// is the single inversion site. The preference resolves async, so the first frames of a mount
	// render the default (show everything) and then hide — the same first-paint behavior the sort and
	// view-mode preferences already have on this screen.
	const hiddenPref = hiddenPrefQuery.data ?? DEFAULT_HIDE_HIDDEN_ITEMS
	const detailsPanelOpen = driveDetailsPanel.useStore(state => state.panelOpen)
	const hiddenFilterApplies = hiddenFilterAppliesTo(variant)
	const hideHidden = hiddenPref && hiddenFilterApplies
	const hiddenDotFilenRoot = useHiddenDotFilenRoot()
	const dotFilenRoot = dotFilenFilterAppliesTo(variant, uuid) ? hiddenDotFilenRoot : null

	// sharedIn ONLY: hide items shared by a blocked user (fail-open — see directoryListing.logic.ts).
	// Every other variant's listing data passes straight through, untouched.
	//
	// The derivations below are memoized by hand: the listing re-renders as it scrolls and on every cursor move and
	// marquee selection change, and the compiler cannot memoize them itself (each one's mutable range spans the hooks
	// that follow it), so it would re-filter and re-sort the listing on every one of those renders.
	const visibleItems = useMemo(
		() => (variant === "sharedIn" ? filterSharedInByBlocked(listedData ?? EMPTY_LISTING, blocked) : (listedData ?? EMPTY_LISTING)),
		[variant, listedData, blocked]
	)
	// Subtree search rooted at the CURRENT directory (uuid), gated to the "drive" variant — recents/
	// favorites/trash/shared have no navigable subtree of their own for it to search. While active,
	// search results stand in for the normal listing query everywhere below: selection, the listbox's
	// keyboard nav, context menus, the bulk bar, and preview siblings all read `sortedItems` alone, so
	// swapping its one source here is what makes every one of them inherited for free.
	const search = useDriveSearch(uuid, variant === "drive")
	const pendingSearch = useDriveStore(state => state.pendingSearch)
	const runPendingSearch = useEffectEvent((query: string) => {
		search.setInput(query)
	})

	// The command palette's hand-off: its words, searched here once this listing is the one it navigated to.
	useEffect(() => {
		if (pendingSearch === null || variant !== "drive" || pendingSearch.splat !== splat) {
			return
		}

		useDriveStore.getState().clearPendingSearch()
		runPendingSearch(pendingSearch.query)
	}, [pendingSearch, variant, splat])

	// The search box names the subtree it searches. The open directory's name comes from the breadcrumb's
	// own name entries (the same query keys), so it costs no request of its own.
	const rootLabel = t("driveMyDrive")
	const currentDirectoryNames = useDirectoryNamesQuery(variant === "drive" ? pathUuids : EMPTY_UUIDS, variant)
	const searchScope = searchInputScope({
		variant,
		uuid,
		rootLabel,
		names: currentDirectoryNames.data
	})
	const searchLabel = searchScope === null ? t("driveSearch") : t("driveSearchIn", { directory: searchScope })

	// Local-substring fallback for every non-"drive" variant (favorites/recents/trash/sharedIn/
	// sharedOut/links) — those have no navigable subtree of their own for the cache-backed engine above,
	// so they get an instant, already-loaded-only name filter instead (filterDriveItemsByLocalSearch's
	// own doc comment). Reset whenever the listing itself changes (variant or the current directory) —
	// mirrors useDriveSearch's own root/enabled reset, so a stale query never survives a navigation into
	// a sibling sharedIn/sharedOut folder. Reset IN RENDER (react.dev's "adjusting state when a prop
	// changes" pattern), not a useEffect — a synchronous setState inside an effect body is a React
	// Compiler lint error (cascading-render risk) here, and this needs no external system either way.
	const listingKey = getPerDirectoryKey(driveLocation)
	const [localFilter, setLocalFilter] = useState("")
	const [localFilterListingKey, setLocalFilterListingKey] = useState(listingKey)

	if (listingKey !== localFilterListingKey) {
		setLocalFilterListingKey(listingKey)
		setLocalFilter("")
	}

	const localSearchActive = variant !== "drive" && localFilter.trim().length > 0
	const locallyFilteredItems = useMemo(
		() => (variant === "drive" ? visibleItems : filterDriveItemsByLocalSearch(visibleItems, localFilter)),
		[variant, visibleItems, localFilter]
	)
	const sourceItems = search.active ? search.results : locallyFilteredItems

	// Threaded ONCE here (not per-row — see driveRow.tsx's own comment) and read down into every row's
	// size column AND the size sort below. Fed the PRE-sort item set (uuid-keyed, order-independent —
	// see useDriveDirectorySizes.logic.ts), not sortedItems: sortedItems below depends on this map, so
	// feeding it sortedItems would be circular. Gated to list view: DriveTile shows no size at all
	// (mirrors filen-mobile's grid item, which never mounts a size query either), so prefetching while
	// the grid is showing would pay for recursive server-side size walks nothing on screen reads. Search
	// hits span the whole subtree, so they show the sizes already cached and warm none.
	const directorySizes =
		useDriveDirectorySizes({ items: sourceItems, enabled: effectiveViewMode === "list", prefetch: !search.active }) ??
		EMPTY_DIRECTORY_SIZES
	// Only a size sort reads the map, so every other sort keeps a stable input and does not re-sort the
	// whole listing each time a streamed size lands. Rows still read the live map for their Size column.
	const sortDirectorySizes = DRIVE_SORT_PARTS[effectiveSort].field === "size" ? directorySizes : EMPTY_DIRECTORY_SIZES
	// Order is resolved BEFORE anything is hidden (see resolveListingDisplayItems) — everything
	// downstream keeps reading `sortedItems` and now sees the post-hide set.
	const display = useMemo(
		() =>
			resolveListingDisplayItems({
				items: sourceItems,
				sortBy: effectiveSort,
				directorySizes: sortDirectorySizes,
				hide: hideHidden,
				dotFilenRoot,
				atDriveRoot: variant === "drive" && uuid === null,
				variant,
				isDotFilenSystemDir,
				// At the drive root `dotFilenRoot` is null only while the setting shows `.filen` (or, for the one
				// worker round trip before the session's root is read, on a page that was never booted authed).
				leadsDirectories: variant === "drive" && uuid === null && dotFilenRoot === null ? isRootDotFilenItem : undefined,
				...(search.active ? { search: { total: search.total, parentPaths: search.parentPaths } } : {})
			}),
		[
			sourceItems,
			effectiveSort,
			sortDirectorySizes,
			hideHidden,
			dotFilenRoot,
			variant,
			uuid,
			search.active,
			search.total,
			search.parentPaths
		]
	)
	const sortedItems = display.items
	const hiddenCount = display.hiddenCount
	const resolvedCount = display.resolvedCount

	// Uploads and copies running into the directory on screen show as its first rows: only where they can
	// land, never over search results. Only how many rows there are is read here, so a progress tick never
	// re-renders the listing; the rows subscribe to their own figures.
	const pendingParentUuid = canWriteVariant(variant, uuid) && !search.active ? uuid : undefined
	const pendingRows = useTransfersStore(state => (pendingParentUuid === undefined ? 0 : pendingRowCount(state, pendingParentUuid)))
	const hasPendingRows = pendingRows > 0
	const [pendingBlock, setPendingBlock] = useState<HTMLDivElement | null>(null)

	const selectedItems = useDriveStore(useShallow(state => state.selectedItems))
	// Bulk consumers (the dialog host, the floating bulk bar, the menus and the clipboard below) always
	// read the freshest metadata for a still-selected row or search hit, not the possibly-stale object
	// captured at select time: writes and socket events replace a row in its listing, never in the
	// selection — see reconcileSelectedItems' own doc comment. Against the listing's unfiltered rows, so a
	// row the local filter hides is kept current too.
	const reconciledSelectedItems = useMemo(
		() => reconcileSelectedItems(selectedItems, search.active ? search.results : visibleItems),
		[selectedItems, search.active, search.results, visibleItems]
	)
	// Each row/tile's membership check is an O(1) `.has()` instead of an O(selected) `.some()` — select-all
	// in a large directory would otherwise make every render O(visible * selected). Keyed by row, so one
	// Shared by me receiver's row being selected never highlights another receiver's.
	const selectedRowKeys = useMemo(() => new Set(selectedItems.map(driveRowKey)), [selectedItems])

	const { isDialogOpen, handleDialogAction, handleEmptyTrash, openPreview, renderActiveDialog } = useDriveDialogHost({
		variant,
		hiddenNoticeApplies: hideHidden,
		infoOpensDetails: true,
		keepsMoved: search.active || movedRowChange({ variant, uuid }) !== "remove"
	})

	// What the empty-space menu and every directory row's New submenu create or upload into. Only offline
	// disables its pickers: the current directory may not be writable while its rows are (a sharedOut
	// root), and each menu gates its own entries.
	const destination = useDirectoryDestination({
		disabled: !isOnline,
		openPreview,
		hiddenNotice: hideHidden,
		testIdPrefix: "drive-listing-upload"
	})

	const cursor = useDriveListboxCursor({ items: sortedItems, variant, splat })
	const { setScrollElement, scrollElement, columns, pendingHeight, list, grid, active, rankThumbnail, registerRef, itemRefs } =
		useDriveVirtualizer(sortedItems, effectiveViewMode, pendingRows, cursor.activeIndex)
	// Scrolled away, the pending rows show as one bar pinned over the listing's top.
	const pendingScrolledAway = useScrolledAway(pendingBlock, scrollElement)

	// A pending row coming or going while the rows are scrolled away moves every item under the reader's
	// eye; scrolling by the same amount keeps them where they were. At the top, the new row shows instead.
	// Another directory opens at its top: a cached one renders into the same scroller, which keeps the last one's offset.
	// Keyed by the listing, as `pendingParentUuid` stays undefined between read-only directories and changes with a search.
	// A reveal scrolls to its row afterwards, in a passive effect (useDriveListboxNav).
	const anchoredPending = useRef({ listingKey, parentUuid: pendingParentUuid, height: pendingHeight })

	useLayoutEffect(() => {
		const previous = anchoredPending.current

		anchoredPending.current = { listingKey, parentUuid: pendingParentUuid, height: pendingHeight }

		if (scrollElement === null) {
			return
		}

		if (previous.listingKey !== listingKey) {
			scrollElement.scrollTo({ top: 0, behavior: "instant" })

			return
		}

		if (previous.parentUuid === pendingParentUuid && scrollElement.scrollTop > 0 && scrollElement.scrollTop >= previous.height) {
			scrollElement.scrollBy({ top: pendingHeight - previous.height, behavior: "instant" })
		}
	}, [listingKey, pendingHeight, pendingParentUuid, scrollElement])

	// Where a slideshow opened from here takes its subdirectories from (the listing's own hide rules).
	const listingSearchActive = search.active || localSearchActive
	const driveRootUuid = useDriveRootUuidQuery().data ?? ""
	// Recents, Favorites and Trash rows name their parent directory from the cache alone, rebuilt only when
	// the listing's rows change (a cursor move or a scroll keeps the value and every cell's render).
	const itemLocations = useMemo(
		() => (showsItemLocation(variant) ? cachedItemLocations({ items: visibleItems, rootUuid: driveRootUuid, rootLabel }) : null),
		[variant, visibleItems, driveRootUuid, rootLabel]
	)
	const slideshowSource = useMemo(
		() =>
			listingSlideshowSource({
				variant,
				pathUuids: splatToUuids(splat),
				searchActive: listingSearchActive,
				hideDotFiles: hideHidden,
				dotFilenRoot,
				rootUuid: driveRootUuid
			}),
		[variant, splat, listingSearchActive, hideHidden, dotFilenRoot, driveRootUuid]
	)

	const handleOpen = useListingOpen({
		items: sortedItems,
		variant,
		splat,
		searchActive: search.active,
		clearSearch: search.clear,
		openPreview,
		slideshowSource
	})

	const { safeActiveIndex, handleKeyDown, handlePointerSelect, handleFocus, handleBlur, setCursor, focusCursor } = useDriveListboxNav({
		items: sortedItems,
		cursor,
		viewMode: effectiveViewMode,
		columns,
		viewportHeight: () => scrollElement?.clientHeight ?? 0,
		virtualizer: active.handle,
		itemRefs,
		variant,
		splat,
		onOpen: handleOpen
	})

	// Rubber-band selection over blank listbox space (list + grid). Owns its own pointer/keyboard/rAF
	// listeners; renders the rectangle returned below inside the scrolled content layer.
	const marquee = useMarqueeSelection({
		items: sortedItems,
		keyOf: driveRowKey,
		viewMode: effectiveViewMode,
		columns,
		geometry: {
			rowHeight: effectiveViewMode === "list" ? ROW_HEIGHT : TILE_ROW_HEIGHT,
			tileWidth: TILE_WIDTH
		},
		offsetTop: pendingHeight,
		selection: {
			read: () => useDriveStore.getState().selectedItems,
			write: items => {
				useDriveStore.getState().setSelectedItems(items)
			}
		},
		scrollElement,
		setCursor
	})

	function clearSelection(): void {
		useDriveStore.getState().clearSelectedItems()
	}

	// A plain click on empty space anywhere in the window drops the selection, as in a file manager.
	useClickAwayDeselect(selectedItems.length > 0, clearSelection)

	// A directory on the route moved or went to the trash (from the sidebar tree, or on another device):
	// the route follows it rather than keep naming a chain that no longer exists. Only My Drive and Shared
	// by me routes are chains of the user's own directories (reroutedRoute).
	useEffect(() => {
		if (variant !== "drive" && variant !== "sharedOut") {
			return
		}

		const path = splatToUuids(splat)

		return subscribeBranchChanges(change => {
			const next = reroutedRoute(variant, path, change, cachedOwnParents)

			if (next === null) {
				return
			}

			const params = { _splat: next.path.join("/") }

			if (next.to === "/drive/$") {
				void navigate({ to: "/drive/$", params, replace: true })
			} else {
				void navigate({ to: "/shared-out/$", params, replace: true })
			}
		})
	}, [variant, splat, navigate])

	// A route naming a directory under another chain (a stale link, another tab's move) takes its real one.
	useEffect(() => {
		if (route?.kind === "moved") {
			void navigate({ to: "/drive/$", params: { _splat: route.path.join("/") }, replace: true })
		}
	}, [route, navigate])

	// Stale-selection purge (sharedIn only): drops any selected item that just became blocked (the
	// user blocked its sharer while viewing this listing) so the bulk bar can never target a
	// now-hidden item. Fail-open, same predicate as the display filter above — an item whose sharer
	// identity doesn't resolve is never purged.
	useEffect(() => {
		if (variant !== "sharedIn") {
			return
		}

		useDriveStore.getState().pruneSelection(item => isVisibleSharedInItem(item, blocked))
	}, [variant, blocked])

	// Ghost-selection purge (search only): search results are PUSH-FED — a live resync can drop a
	// selected hit with no navigation involved — so nothing else intersects `selectedItems` with the
	// live result set ([variant, splat] in useDriveListboxNav only resets on navigation; SearchInput's
	// own onKeyDown consumes Escape locally to clear the query, so drive.clearSelection never reaches
	// the store either). Mirrors the sharedIn purge above. `sortedItems` is memoized above, so this
	// re-runs when a push, the sort, a size or the hide filter changes it, never on an unrelated
	// re-render. The normal listing's rows are the next effect's.
	useEffect(() => {
		if (!search.active) {
			return
		}

		const live = new Set(sortedItems.map(item => item.data.uuid))

		useDriveStore.getState().pruneSelection(item => live.has(item.data.uuid))
	}, [search.active, sortedItems])

	// The same outside a search: a selected row that left the listing (restored, moved, archived or emptied elsewhere, or
	// dropped by a refetch) leaves the selection, whose actions run by uuid wherever the item is by then. Against the
	// loaded rows, not the displayed ones: the local filter deselects nothing.
	useEffect(() => {
		if (search.active || listedData === undefined || useDriveStore.getState().selectedItems.length === 0) {
			return
		}

		const live = new Set(listedData.map(driveRowKey))

		useDriveStore.getState().pruneSelection(item => live.has(driveRowKey(item)))
	}, [search.active, listedData])

	// The page showing the route's own state in place of the rows takes their selection with it; search hits show over it.
	useEffect(() => {
		if (unlisted && !search.active) {
			useDriveStore.getState().clearSelectedItems()
		}
	}, [unlisted, search.active])

	// Hidden-selection purge: a row the display filter removed must not stay selected, or the floating
	// bulk bar keeps offering Trash/Move/Delete over rows the user can neither see nor verify (its
	// confirms count rows, they don't name them). Keyed by the display pipeline's own output, not the
	// selection's names: the store holds the pre-rename snapshot of a row just renamed to a dot-name.
	const hiddenUuids = display.hiddenUuids

	useEffect(() => {
		if (hiddenUuids.length === 0) {
			return
		}

		const hidden = new Set(hiddenUuids)

		useDriveStore.getState().pruneSelection(item => !hidden.has(item.data.uuid))
	}, [hiddenUuids])

	// null (a column header's third click) clears this location back to the default order.
	// Each write goes through saveSetting (logged + toasted on failure, never an unhandled rejection); the
	// refetch, which makes the stored value the displayed one, runs only for a stored write.
	async function applySortChange(next: DriveSortBy | null): Promise<void> {
		const stored = await saveSetting(() =>
			setSortPreferences(
				next === null ? withSortCleared(sortPrefs, driveLocation) : withSortSelection(sortPrefs, driveLocation, next)
			)
		)

		if (stored) {
			await sortPrefsQuery.refetch()
		}
	}

	async function applyViewModeChange(next: DriveViewMode): Promise<void> {
		if (await saveSetting(() => setViewModePreferences(withViewModeSelection(viewModePrefs, driveLocation, next)))) {
			await viewModePrefsQuery.refetch()
		}
	}

	async function applyHideHiddenItemsChange(next: boolean): Promise<void> {
		if (await saveSetting(() => setHideHiddenItems(next))) {
			await hiddenPrefQuery.refetch()
		}
	}

	// The actions below are defined, with their default combos, in features/drive/lib/keymap.ts.
	//
	// Every action below stands down under any open dialog or menu (OUTSIDE_OVERLAYS): that layer owns the
	// keyboard, and the key keeps its default for it, as the guard runs before any preventDefault. A row's
	// ⋯ menu counts, so nothing here acts on the listing from under it.
	//
	// Browser default for mod+a is "select all page text" — must
	// preventDefault or the native selection would visibly compete with the drive-item selection.
	// Withheld (preventDefault still runs, so the browser default stays suppressed either way)
	// while the cache-backed search is still converging (warming/searching-empty/background) — only
	// offered once the result set has settled, so the user can't "select all" a partial/still-growing
	// window (mirrors mobile's own gate, searchStatus.logic.ts's isSearchConverging).
	useAction(
		"drive.selectAll",
		keyboardEvent => {
			keyboardEvent.preventDefault()

			if (search.active && isSearchConverging(search.status)) {
				return
			}

			// Undecryptable items are excluded from the selection set itself (not just gated out of bulk
			// actions later): every bulk action needs decrypted metadata, so an undecryptable row could
			// never be acted on — mirrors mobile's select-all, which builds its set from decryptable items
			// only (selectableForSelectAll).
			useDriveStore.getState().setSelectedItems(selectableForSelectAll(sortedItems))
		},
		OUTSIDE_OVERLAYS,
		[sortedItems, search.active, search.status]
	)

	// No preventDefault — bare Escape has no disruptive browser
	// default. A dialog or menu takes Escape itself; a bulk context menu whose selection vanished
	// mid-open would swap its content component underneath Base UI and then stay stuck open.
	useAction(
		"drive.clearSelection",
		() => {
			useDriveStore.getState().clearSelectedItems()
		},
		OUTSIDE_OVERLAYS
	)

	useAction(
		"drive.toggleView",
		() => {
			void applyViewModeChange(effectiveViewMode === "list" ? "grid" : "list")
		},
		OUTSIDE_OVERLAYS,
		[effectiveViewMode, applyViewModeChange]
	)

	// A search hit whose parent is not the directory on screen, as its row tells it (useDriveItemCell's searchHit).
	function isSearchHitRow(item: DriveItem): boolean {
		return search.active && (search.parentPaths.get(item.data.uuid)?.length ?? 0) > 0
	}

	// The listing's keys run what the menus would offer and enable, through the one dispatcher the menus use.
	function actionHandlers(): DriveActionHandlers {
		return {
			variant,
			onDialogAction: handleDialogAction,
			navigate: target => {
				void navigate(target)
			}
		}
	}

	// The selection's entries (the bar's, and a right-click's inside it), computed when a key asks rather than on every
	// render.
	function selectionActions(): DriveActionDescriptor[] {
		return driveSelectionActions(reconciledSelectedItems, variant, { isOnline, offline: offlineMarks(), desktop: isDesktopApp() })
	}

	// Runs `id` on the selection where its menu offers it enabled. A key in the merged offline section is the section's:
	// Drive's selection stays under it untouched.
	function runOnSelection(keyboardEvent: KeyboardEvent, id: DriveActionId): void {
		if (fromOfflineSection(keyboardEvent)) {
			return
		}

		const descriptor = offersAction(selectionActions(), id)

		if (descriptor !== undefined) {
			keyboardEvent.preventDefault()
			runDriveAction(descriptor, reconciledSelectedItems, actionHandlers())
		}
	}

	// The item under the cursor, where its menu offers `id` enabled. The row's menu has Open (and Open as text in its
	// place) and, for a search hit, Open containing directory.
	function cursorOffers(item: DriveItem | undefined, id: DriveActionId): DriveActionDescriptor | undefined {
		return item === undefined
			? undefined
			: offersAction(
					driveSelectionActions([item], variant, {
						isOnline,
						offline: offlineMarks(),
						desktop: isDesktopApp(),
						open: true,
						searchHit: isSearchHitRow(item)
					}),
					id
				)
	}

	function runOnCursor(keyboardEvent: KeyboardEvent, id: DriveActionId): void {
		if (fromOfflineSection(keyboardEvent)) {
			return
		}

		const item = sortedItems[safeActiveIndex]
		const descriptor = cursorOffers(item, id)

		if (item !== undefined && descriptor !== undefined) {
			keyboardEvent.preventDefault()
			runDriveAction(descriptor, [item], actionHandlers())
		}
	}

	// A key whose action offline disables is off with it (enabled), so the palette does not offer it either. Download
	// stays on: its handler keeps Mod+S from the browser's Save Page As.
	function onlineGated(id: DriveActionId): Options {
		return { ...OUTSIDE_OVERLAYS, enabled: isOnline || !isDriveActionOfflineGated(id) }
	}

	const cursorDeps = [sortedItems, safeActiveIndex, variant, isOnline, search.active, search.parentPaths]
	const selectionDeps = [reconciledSelectedItems, variant, isOnline]

	// The cursor item's own entries.
	useAction(
		"drive.rename",
		keyboardEvent => {
			runOnCursor(keyboardEvent, "rename")
		},
		onlineGated("rename"),
		cursorDeps
	)

	useAction(
		"drive.versions",
		keyboardEvent => {
			runOnCursor(keyboardEvent, "versions")
		},
		OUTSIDE_OVERLAYS,
		cursorDeps
	)

	useAction(
		"drive.color",
		keyboardEvent => {
			runOnCursor(keyboardEvent, "color")
		},
		onlineGated("color"),
		cursorDeps
	)

	useAction(
		"drive.openAsText",
		keyboardEvent => {
			runOnCursor(keyboardEvent, "openAsText")
		},
		OUTSIDE_OVERLAYS,
		cursorDeps
	)

	// The public link's URL to the clipboard, as the row menu's Copy link does.
	useAction(
		"drive.copyLink",
		keyboardEvent => {
			runOnCursor(keyboardEvent, "copyLink")
		},
		onlineGated("copyLink"),
		cursorDeps
	)

	useAction(
		"drive.info",
		keyboardEvent => {
			runOnCursor(keyboardEvent, "info")
		},
		OUTSIDE_OVERLAYS,
		cursorDeps
	)

	// The selection's entries, as the selection bar runs them.
	useAction(
		"drive.copyTo",
		keyboardEvent => {
			runOnSelection(keyboardEvent, "copy")
		},
		onlineGated("copy"),
		selectionDeps
	)

	useAction(
		"drive.share",
		keyboardEvent => {
			runOnSelection(keyboardEvent, "share")
		},
		onlineGated("share"),
		selectionDeps
	)

	// preventDefault whenever the listing takes the key, guarded case or not — Backspace's "navigate back" in the
	// engines that still have it. It runs what takes the selection out of this listing (driveDeleteKeyTarget): trash,
	// stop a share, disable a link. Nothing in the trash itself, where deleting forever has its own confirmed key.
	useAction(
		"drive.trash",
		keyboardEvent => {
			keyboardEvent.preventDefault()

			if (fromOfflineSection(keyboardEvent)) {
				return
			}

			const descriptors = selectionActions()
			const target = driveDeleteKeyTarget(descriptors)
			const descriptor = target === null ? undefined : offersAction(descriptors, target)

			if (descriptor !== undefined) {
				runDriveAction(descriptor, reconciledSelectedItems, actionHandlers())
			}
		},
		onlineGated("trash"),
		selectionDeps
	)

	// The trash's two dispositions: a selection's confirmed by its dialog, one item's restore direct as in its menu.
	useAction(
		"drive.restore",
		keyboardEvent => {
			runOnSelection(keyboardEvent, "restore")
		},
		onlineGated("restore"),
		selectionDeps
	)

	useAction(
		"drive.deletePermanently",
		keyboardEvent => {
			runOnSelection(keyboardEvent, "deletePermanently")
		},
		onlineGated("deletePermanently"),
		selectionDeps
	)

	useAction(
		"drive.toggleFavorite",
		keyboardEvent => {
			runOnSelection(keyboardEvent, "favorite")
		},
		onlineGated("favorite"),
		selectionDeps
	)

	useAction(
		"drive.move",
		keyboardEvent => {
			runOnSelection(keyboardEvent, "move")
		},
		onlineGated("move"),
		selectionDeps
	)

	// The directory holding this one, with the one just left selected, as Finder and Explorer do. The flat listings
	// (recents, favorites, trash, links) and a root have no parent to go to.
	useAction(
		"drive.goUp",
		keyboardEvent => {
			const current = pathUuids.at(-1)

			if (current === undefined) {
				return
			}

			keyboardEvent.preventDefault()

			const parentSplat = pathUuids.slice(0, -1).join("/")

			useDriveStore.getState().requestReveal({ uuid: current, variant, splat: parentSplat })
			void navigate({ to: driveRouteIdFor(variant), params: { _splat: parentSplat } })
		},
		OUTSIDE_OVERLAYS,
		[splat, variant, navigate]
	)

	// Scoped to the listbox: Enter opens the focused row, and is every other control's own key. A row's ⋯ trigger owns
	// its keys, its native click opening its menu.
	const openRef = useAction(
		"drive.open",
		keyboardEvent => {
			if (listboxKeyTargetIsInteractive(keyboardEvent.target)) {
				return
			}

			keyboardEvent.preventDefault()
			handleOpen(safeActiveIndex)
		},
		OUTSIDE_OVERLAYS,
		[handleOpen, safeActiveIndex]
	)

	// The focused row's own menu, selection-aware like a right-click on it; the only way to it on a Mac keyboard.
	const itemMenuRef = useAction(
		"drive.openItemMenu",
		keyboardEvent => {
			if (openOptionContextMenu(keyboardEvent.target)) {
				keyboardEvent.preventDefault()
			}
		},
		OUTSIDE_OVERLAYS
	)

	// A focused search hit's own directory, the hit selected there. Scoped like Open: Shift+Enter is every other
	// control's own key.
	const containingDirectoryRef = useAction(
		"drive.openContainingDirectory",
		keyboardEvent => {
			if (listboxKeyTargetIsInteractive(keyboardEvent.target)) {
				return
			}

			runOnCursor(keyboardEvent, "openContainingDirectory")
		},
		onlineGated("openContainingDirectory"),
		cursorDeps
	)

	// The listbox element is where the scoped actions listen. Stable, or every render of the listing would detach and
	// re-attach all of them.
	const listboxElementRef = useRef<HTMLDivElement | null>(null)
	const listboxRef = (element: HTMLDivElement | null) => {
		listboxElementRef.current = element
		openRef(element)
		itemMenuRef(element)
		containingDirectoryRef(element)
	}

	// preventDefault whenever the listing takes the key — mod+s's browser default (Save Page As) must never fire over it.
	// It downloads where the selection's menu offers Download enabled (never in the trash, offline or with an undecryptable
	// item), synchronously off the keydown so the save picker keeps its user activation.
	useAction(
		"drive.download",
		keyboardEvent => {
			keyboardEvent.preventDefault()
			runOnSelection(keyboardEvent, "download")
		},
		OUTSIDE_OVERLAYS,
		selectionDeps
	)

	// mod+c/x/v and the Paste entry in the upload menus. A paste always lands in the directory on
	// screen, whatever is selected.
	const paste = useDriveClipboard({
		variant,
		uuid,
		ancestry: pathUuids,
		listing: listedData,
		selectedItems: reconciledSelectedItems,
		isOnline
	})

	// The upload menus' Clear clipboard, where they offer it.
	useAction(
		"drive.clearClipboard",
		keyboardEvent => {
			if (paste.clearable) {
				keyboardEvent.preventDefault()
				paste.clear()
			}
		},
		OUTSIDE_OVERLAYS,
		[paste.clearable, paste.clear]
	)

	// Select-all's complement, under select-all's own rules: never over a still-converging search, never an
	// undecryptable row.
	useAction(
		"drive.invertSelection",
		keyboardEvent => {
			keyboardEvent.preventDefault()

			if ((search.active && isSearchConverging(search.status)) || fromOfflineSection(keyboardEvent)) {
				return
			}

			useDriveStore
				.getState()
				.setSelectedItems(selectableForSelectAll(sortedItems).filter(item => !selectedRowKeys.has(driveRowKey(item))))
		},
		OUTSIDE_OVERLAYS,
		[sortedItems, selectedRowKeys, search.active, search.status]
	)

	// Keyboard focus back on the cursor row (from the search box, a toolbar control, anywhere on the page).
	useAction(
		"drive.focusListing",
		keyboardEvent => {
			if (sortedItems.length > 0) {
				keyboardEvent.preventDefault()
				focusCursor()
			}
		},
		OUTSIDE_OVERLAYS,
		// focusCursor closes over the view mode, column count and active virtualizer, none of which moves sortedItems.
		[sortedItems, focusCursor]
	)

	// The trash toolbar's Empty trash, behind its own confirm.
	useAction(
		"drive.emptyTrash",
		keyboardEvent => {
			if (isOnline && isEmptyTrashTriggerVisible(variant, visibleItems.length)) {
				keyboardEvent.preventDefault()
				handleEmptyTrash()
			}
		},
		OUTSIDE_OVERLAYS,
		[isOnline, variant, visibleItems.length]
	)

	// The Display menu's view and hidden-items choices, and the sort menu's orders in turn.
	useAction(
		"drive.listView",
		keyboardEvent => {
			keyboardEvent.preventDefault()
			void applyViewModeChange("list")
		},
		OUTSIDE_OVERLAYS,
		[applyViewModeChange]
	)

	useAction(
		"drive.gridView",
		keyboardEvent => {
			keyboardEvent.preventDefault()
			void applyViewModeChange("grid")
		},
		OUTSIDE_OVERLAYS,
		[applyViewModeChange]
	)

	useAction(
		"drive.toggleHiddenItems",
		keyboardEvent => {
			if (hiddenFilterApplies) {
				keyboardEvent.preventDefault()
				void applyHideHiddenItemsChange(!hiddenPref)
			}
		},
		OUTSIDE_OVERLAYS,
		[hiddenFilterApplies, hiddenPref]
	)

	useAction(
		"drive.cycleSort",
		keyboardEvent => {
			if (isSortableVariant(variant) && listingReady) {
				keyboardEvent.preventDefault()
				void applySortChange(nextSortOrder(effectiveSort))
			}
		},
		OUTSIDE_OVERLAYS,
		[variant, listingReady, effectiveSort, applySortChange]
	)

	// The desktop app's reload keys reload the listing on screen, never the app.
	useAction(
		"drive.refresh",
		keyboardEvent => {
			keyboardEvent.preventDefault()

			if (isOnline) {
				void listingQuery.refetch()
			}
		},
		OUTSIDE_OVERLAYS,
		[isOnline, listingQuery.refetch]
	)

	// The desktop app's offline store (never in a browser). Offline, a directory inside a marked tree that the listing
	// has no rows for shows the store's entries, and a search also lists the stored entries its hits leave out. That
	// includes a listing that failed before the app knew it was offline (settled as an error, which a retry while
	// offline only pauses).
	const offlineStore = offlineMarks() !== undefined
	const heldDirectory = useOfflineHas("directories", uuid ?? "")
	const offlineFallback =
		offlineStore &&
		(variant === "drive" || variant === "sharedIn" || variant === "sharedOut") &&
		uuid !== null &&
		(listingQuery.fetchStatus === "paused" || !isOnline) &&
		listingQuery.data === undefined &&
		heldDirectory
	const offlineSearch = offlineStore && !isOnline && search.active && search.input.trim().length > 0
	// Inside a marked tree, the store's hits are those below the searched directory; elsewhere the whole store's.
	const offlineSearchWithin = heldDirectory ? uuid : null

	function openFallbackDirectory(row: OfflineListRow): void {
		// The level opened names itself from the row (its breadcrumb and search box), as its name query waits offline.
		queryClient.setQueryData(driveNamesQueryKey(directoryNameScope(variant), row.uuid), row.name)
		void navigate({ to: driveRouteIdFor(variant), params: { _splat: splat === "" ? row.uuid : `${splat}/${row.uuid}` } })
	}

	// Offline, the store's hits stand in for an empty, failed or still unsettled search when it has any.
	function withOfflineSearchHits(node: ReactNode): ReactNode {
		return offlineSearch ? (
			<OfflineSearchHits
				query={search.input}
				hits={search.results}
				within={offlineSearchWithin}
				hideHidden={hideHidden}
				onOpenDirectory={search.clear}
				fallback={node}
			/>
		) : (
			node
		)
	}

	// What the selection bar and the details panel need: search hits show whatever the listing's own state is.
	const rowsShown = listingReady || search.active
	const isSearchTruncated = search.active && search.total > BigInt(resolvedCount)
	const searchFooterVisible = search.active && (search.status === "background" || isSearchTruncated)
	// Every row that exists here was removed by the display filter: AllHiddenMessage takes the place of the
	// "No matches"/"Nothing here yet" states below.
	const allHidden = sortedItems.length === 0 && hiddenCount > 0

	// Right-clicking the listing's own empty space — between tiles, below the last row, an empty
	// directory's placeholder — opens what the directory offers as a destination (destinationMenu.tsx) and
	// drops the selection, as a file manager's background menu does. Rows and tiles keep their own item menu.
	function withBackgroundMenu(surface: ReactElement): ReactNode {
		return (
			<UploadContextMenu
				actions={destination.actionsFor(uuid)}
				disabled={writeDisabled}
				paste={paste}
				onOpen={clearSelection}
				render={surface}
			/>
		)
	}

	function renderEmptyListing(): ReactNode {
		return allHidden ? (
			<AllHiddenMessage />
		) : localSearchActive ? (
			// The local-filter empty state — a non-matching query on a non-empty listing reads as "no matches", never
			// the generic "nothing here yet" onboarding copy (same distinction the contacts list makes for its own search).
			<NoResultsMessage />
		) : (
			<EmptyState
				variant="empty"
				driveVariant={variant}
				// The listing's dropzone uploads here exactly when the New menu below is offered.
				droppable={!writeDisabled}
				// Inline affordance for an empty, writable location — the toolbar's own New menu (not a second
				// create/upload implementation), so it can never drift from what the toolbar offers. Hidden wherever
				// the toolbar's is disabled (writeDisabled covers non-writable variants, a still-loading listing and
				// offline — see its own doc comment above).
				action={
					writeDisabled ? undefined : (
						// The toolbar's copy owns the shortcut: both registering it would open two dialogs.
						<NewMenu
							parentUuid={uuid}
							openPreview={openPreview}
							hiddenNotice={hideHidden}
							paste={paste}
							shortcut={false}
						/>
					)
				}
			/>
		)
	}

	// The column header + virtualized listbox — identical shape whether sortedItems is the normal
	// listing or (search.active) the search results; only the per-row/tile searchParentPath and the
	// trailing footer differ. Kept as one render function rather than duplicated JSX in both branches
	// below.
	function renderListboxContent(): ReactNode {
		return (
			<>
				{effectiveViewMode === "list" ? (
					<ListColumnHeader
						sort={effectiveSort}
						onSortChange={next => {
							void applySortChange(next)
						}}
						disabled={!isSortableVariant(variant)}
					/>
				) : null}
				<div className="relative flex min-h-0 flex-1 flex-col">
					{hasPendingRows && pendingParentUuid !== undefined && pendingScrolledAway ? (
						<PendingUploadsBar
							parentUuid={pendingParentUuid}
							onShow={() => {
								scrollElement?.scrollTo({ top: 0, behavior: "smooth" })
							}}
						/>
					) : null}
					{withBackgroundMenu(
						// The scroller holds the listbox and, offline, the store's search hits below it. The marquee reads
						// its paddings for its hit math.
						<div
							ref={setScrollElement}
							onPointerDown={marquee.onPointerDown}
							// A press on the scroller's own space (the grid's inset, below the store's search hits) keeps the
							// keys in the listbox, as a press on its blank space does.
							onMouseDown={event => {
								if (event.button === 0 && event.target === event.currentTarget) {
									event.preventDefault()
									listboxElementRef.current?.focus({ preventScroll: true })
								}
							}}
							// A drag of drive items resting near its edge scrolls the listing (pointerDrag.ts).
							data-filen-drag-scroll=""
							className="flex min-h-0 flex-1 scrollbar-gutter-stable flex-col overflow-y-auto"
							style={effectiveViewMode === "grid" ? GRID_LISTBOX_STYLE : undefined}
						>
							{/* Fills the scroller (a press on its blank space lands on it), unless the store's hits follow. */}
							<div
								ref={listboxRef}
								role="listbox"
								aria-multiselectable="true"
								aria-label={t("driveListLabel")}
								tabIndex={-1}
								onKeyDown={handleKeyDown}
								onFocus={handleFocus}
								onBlur={handleBlur}
								className={offlineSearch ? "shrink-0 outline-none" : "flex-1 outline-none"}
							>
								{/* Generic layout wrappers between the listbox and its options: role="presentation" keeps
						    the owned-element relationship intact (an unlabelled generic in between breaks it). */}
								<ThumbnailRankContext value={rankThumbnail}>
									<ItemLocationContext value={itemLocations}>
										<div
											role="presentation"
											style={{ position: "relative", width: "100%", height: active.totalSize }}
										>
											<MarqueeRect store={marquee.rectStore} />
											{hasPendingRows && pendingParentUuid !== undefined ? (
												<PendingUploads
													parentUuid={pendingParentUuid}
													viewMode={effectiveViewMode}
													columns={columns}
													blockRef={setPendingBlock}
												/>
											) : null}
											{effectiveViewMode === "list"
												? list.virtualItems.map(virtualRow => {
														const item = sortedItems[virtualRow.index]

														if (!item) {
															return null
														}

														// exactOptionalPropertyTypes forbids passing searchParentPath={undefined} outright (a distinct
														// state from "omitted") — spread it in only when there's a real string to show.
														const parentPath = search.active
															? search.parentPaths.get(item.data.uuid)
															: undefined

														return (
															<DriveRow
																key={virtualRow.key}
																item={item}
																index={virtualRow.index}
																total={sortedItems.length}
																selected={selectedRowKeys.has(driveRowKey(item))}
																active={virtualRow.index === safeActiveIndex}
																variant={variant}
																splat={splat}
																start={virtualRow.start}
																{...(parentPath !== undefined ? { searchParentPath: parentPath } : {})}
																directorySize={directorySizes.get(item.data.uuid)}
																selectedItems={reconciledSelectedItems}
																onPointerSelect={handlePointerSelect}
																onCursorMove={setCursor}
																onOpen={handleOpen}
																onDialogAction={handleDialogAction}
																destinationActions={destination.actionsFor}
																registerRef={registerRef}
															/>
														)
													})
												: grid.virtualItems.map(virtualRow => (
														<div
															key={virtualRow.key}
															role="presentation"
															style={{
																position: "absolute",
																top: 0,
																left: 0,
																width: "100%",
																transform: `translateY(${String(virtualRow.start)}px)`,
																display: "grid",
																gridTemplateColumns: `repeat(${String(columns)}, minmax(0, 1fr))`
															}}
														>
															{Array.from({ length: columns }, (_, column) => {
																const itemIndex = virtualRow.index * columns + column
																const item = sortedItems[itemIndex]

																if (!item) {
																	return null
																}

																// exactOptionalPropertyTypes forbids passing searchParentPath={undefined} outright (a
																// distinct state from "omitted") — spread it in only when there's a real string to show.
																const parentPath = search.active
																	? search.parentPaths.get(item.data.uuid)
																	: undefined

																return (
																	<DriveTile
																		key={driveRowKey(item)}
																		item={item}
																		index={itemIndex}
																		total={sortedItems.length}
																		selected={selectedRowKeys.has(driveRowKey(item))}
																		active={itemIndex === safeActiveIndex}
																		variant={variant}
																		splat={splat}
																		{...(parentPath !== undefined
																			? { searchParentPath: parentPath }
																			: {})}
																		selectedItems={reconciledSelectedItems}
																		onPointerSelect={handlePointerSelect}
																		onCursorMove={setCursor}
																		onOpen={handleOpen}
																		onDialogAction={handleDialogAction}
																		destinationActions={destination.actionsFor}
																		registerRef={registerRef}
																	/>
																)
															})}
														</div>
													))}
										</div>
									</ItemLocationContext>
								</ThumbnailRankContext>
							</div>
							{offlineSearch ? (
								<OfflineSearchHits
									query={search.input}
									hits={search.results}
									within={offlineSearchWithin}
									hideHidden={hideHidden}
									onOpenDirectory={search.clear}
									scrollElement={scrollElement}
									// Below the hits (and, in the grid, the scroller's top inset).
									scrollMargin={active.totalSize + (effectiveViewMode === "grid" ? GRID_INSET : 0)}
									scrollPadding={effectiveViewMode === "grid" ? GRID_INSET : 0}
									fallback={null}
								/>
							) : null}
						</div>
					)}
				</div>
				{/* One strip, one 32px row — the search progress notes and the hidden-row count share it, so
				    they can never stack into a second bar. Both search reads compare against the PRE-hide
				    count: post-hide, "Showing N of M" would render forever and its N would mean the wrong
				    thing (delivered matches, not displayed rows). */}
				{searchFooterVisible || hiddenCount > 0 ? (
					<div className="flex h-8 shrink-0 items-center justify-center gap-2 border-t border-border/50 px-3 text-xs text-muted-foreground">
						{search.active && search.status === "background" ? (
							<Spinner
								aria-hidden="true"
								className="size-3"
							/>
						) : null}
						{isSearchTruncated ? (
							<span>
								{search.totalIsLowerBound
									? t("driveSearchShowingOfMoreThan", {
											shown: resolvedCount,
											total: moreThanCount(search.total, true).toString()
										})
									: t("driveSearchShowingOf", { shown: resolvedCount, total: search.total.toString() })}
							</span>
						) : null}
						{searchFooterVisible && hiddenCount > 0 ? <span aria-hidden="true">·</span> : null}
						{hiddenCount > 0 ? <span>{t("driveHiddenItemsNotShown", { count: hiddenCount })}</span> : null}
					</div>
				) : null}
			</>
		)
	}

	return (
		<>
			{/* Card top row: breadcrumbs left, the action-button cluster right. Everything down to the
			    listing runs full width at px-3, the listing rows' own inset, so the page's left and right
			    content edges line up with the table's first column and its trailing ⋯ column. */}
			<header className="flex h-14 shrink-0 items-center justify-between gap-4 border-b border-border/50 px-3 app-region-chrome">
				<Breadcrumb
					variant={variant}
					splat={splat}
				/>
				<div className="flex shrink-0 items-center gap-2">
					{/* The whole trash, not the rows the filter leaves: Empty trash acts on all of it. */}
					{isEmptyTrashTriggerVisible(variant, visibleItems.length) ? (
						<EmptyTrashButton
							onClick={handleEmptyTrash}
							disabled={!isOnline}
							offlineTitle={!isOnline ? t("common:offlineActionDisabled") : undefined}
						/>
					) : null}
					<NewMenu
						parentUuid={uuid}
						disabled={writeDisabled}
						openPreview={openPreview}
						offline={!isOnline}
						hiddenNotice={hideHidden}
						paste={paste}
					/>
				</div>
			</header>
			{/* Controls row: sort + display left, search right — bordered controls, room to grow. */}
			<div className="flex shrink-0 items-center justify-between gap-2 px-3 pt-4 app-region-chrome">
				<div className="flex items-center gap-2">
					<SortMenu
						value={effectiveSort}
						onChange={next => {
							void applySortChange(next)
						}}
						disabled={!isSortableVariant(variant) || !listingReady}
					/>
					<ViewModeToggle
						value={effectiveViewMode}
						onChange={next => {
							void applyViewModeChange(next)
						}}
						{...(hiddenFilterApplies
							? {
									hiddenItems: {
										show: !hiddenPref,
										onChange: next => {
											void applyHideHiddenItemsChange(!next)
										}
									}
								}
							: {})}
						detailsPanel={{
							show: detailsPanelOpen,
							onChange: next => {
								// The kept preference only: opening it here neither selects nor moves focus.
								driveDetailsPanel.useStore.setState({ panelOpen: next, focusRequestedFor: null })
							}
						}}
					/>
				</div>
				{/* Every variant gets a filter box — "drive" drives the cache-backed recursive engine
					above, every other variant drives the instant local name filter (localFilter) instead.
					Same component either way (mod+f focuses it, Escape/the X button clears it) — only which
					state it's bound to differs. */}
				<SearchInput
					action="drive.search"
					label={searchLabel}
					onFocusList={focusCursor}
					value={variant === "drive" ? search.input : localFilter}
					onChange={variant === "drive" ? search.setInput : setLocalFilter}
					onClear={
						variant === "drive"
							? search.clear
							: () => {
									setLocalFilter("")
								}
					}
				/>
			</div>
			<UploadDropzone
				parentUuid={uuid}
				disabled={writeDisabled}
			>
				<ListingDropSurface
					uuid={uuid}
					ancestry={pathUuids}
					// Not over search results: they come from all over the subtree, not from the directory on
					// screen.
					disabled={!canDragVariant(variant) || !listingReady || search.active}
				>
					{/* Full bleed to the content card's side and bottom edges; only the top rule separates it
					    from the controls above. */}
					<div className="flex min-h-0 flex-1 flex-col overflow-hidden border-t border-border/70 bg-background">
						{search.active ? (
							// Offline the SDK's search may not settle for minutes: the store's hits, a local read, show meanwhile.
							search.status === "warming" ? (
								withOfflineSearchHits(<LoadingState size="lg" />)
							) : search.status === "searching-empty" ? (
								withOfflineSearchHits(
									<div className="flex flex-1 flex-col items-center justify-center gap-2 overflow-y-auto">
										<Spinner className="size-5 text-muted-foreground" />
										<p className="text-sm text-muted-foreground">{t("driveSearchStillSearching")}</p>
									</div>
								)
							) : search.status === "terminal" ? (
								withOfflineSearchHits(
									<div className="flex flex-1 overflow-y-auto">
										<EmptyMessage
											icon={CircleAlertIcon}
											title={t("driveSearchUnavailable")}
										/>
									</div>
								)
							) : sortedItems.length === 0 ? (
								withOfflineSearchHits(
									<div className="flex flex-1 overflow-y-auto">
										{allHidden ? <AllHiddenMessage /> : <NoResultsMessage />}
									</div>
								)
							) : (
								renderListboxContent()
							)
						) : offlineFallback ? (
							<OfflineDirectoryFallback
								uuid={uuid}
								hideHidden={hideHidden}
								onOpenDirectory={openFallbackDirectory}
							/>
						) : gone !== null && uuid !== null && (variant === "drive" || variant === "sharedIn" || variant === "sharedOut") ? (
							<div className="flex flex-1 overflow-y-auto">
								<DirectoryGoneState
									state={gone}
									variant={variant}
									uuid={uuid}
									onOpenTrash={() => {
										void navigate({ to: "/trash" })
									}}
									onOpenDirectory={directory => {
										void navigate({ to: "/drive/$", params: { _splat: directory } })
									}}
									onLeave={() => {
										void navigate({ to: driveRouteIdFor(variant), params: { _splat: "" } })
									}}
								/>
							</div>
						) : routeHeld ? (
							// Offline, the listing it holds back is paused: that, not a spinner, is what to say meanwhile.
							<PendingState
								fetchStatus={listingQuery.fetchStatus === "paused" ? "paused" : "fetching"}
								size="lg"
							/>
						) : listingQuery.status === "pending" ? (
							<PendingState
								fetchStatus={listingQuery.fetchStatus}
								size="lg"
							/>
						) : listingQuery.status === "error" &&
						  isBlockingListingError(listingQuery.isRefetchError, listingQuery.data !== undefined) ? (
							<div className="flex flex-1 overflow-y-auto">
								<EmptyState
									variant="error"
									error={asErrorDTO(listingQuery.error)}
									onRetry={() => {
										void listingQuery.refetch()
									}}
								/>
							</div>
						) : sortedItems.length === 0 && !hasPendingRows ? (
							withBackgroundMenu(<div className="flex flex-1 overflow-y-auto">{renderEmptyListing()}</div>)
						) : (
							renderListboxContent()
						)}
					</div>
					{/* Floating selection bar, centred on the whole window (the shell's bar slot), replacing nothing in
					    the toolbar. The slot sits in the row's drag region, so the bar opts out of it. */}
					{rowsShown && selectedItems.length > 0 && windowBarSlot !== null
						? createPortal(
								<div className="max-w-full app-region-no-drag">
									<BulkActionBar
										variant={variant}
										selectedItems={reconciledSelectedItems}
										onDialogAction={handleDialogAction}
										onOpen={item => {
											const index = sortedItems.findIndex(candidate => driveRowKey(candidate) === driveRowKey(item))

											if (index !== -1) {
												handleOpen(index)
											}
										}}
										searchHit={isSearchHitRow}
										destination={item => ({
											actionsFor: destination.actionsFor,
											ancestry: [...pathUuids, item.data.uuid],
											pasteShortcut: false
										})}
									/>
								</div>,
								windowBarSlot
							)
						: null}
				</ListingDropSurface>
			</UploadDropzone>
			{destination.host}
			{rowsShown ? (
				<DriveDetailsHost
					items={reconciledSelectedItems}
					variant={variant}
					suspended={isDialogOpen}
					onDialogAction={handleDialogAction}
				/>
			) : null}
			{renderActiveDialog()}
		</>
	)
}
