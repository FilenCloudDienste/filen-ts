import { useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { driveItemName, formatBytes, nameSearchKey, type CopyJobGlyph } from "@filen/shared"
import { ChevronRightIcon, DownloadIcon, FolderXIcon } from "lucide-react"
import type { AnyItemWithContext, DirPublicInfo, DirPublicLink } from "@filen/sdk-rs"
import { type DriveSortBy } from "@/features/drive/lib/sort"
import { type DriveViewMode } from "@/features/drive/lib/preferences"
import { KEEP_SELECTION_PROPS } from "@/features/drive/lib/clickAway.logic"
import { SearchInput } from "@/features/drive/components/searchInput"
import { SortMenu } from "@/features/drive/components/sortMenu"
import { ViewModeToggle } from "@/features/drive/components/viewModeToggle"
import { useClickAwayDeselect } from "@/features/drive/hooks/useClickAwayDeselect"
import {
	useLinkSaveable,
	usePublicDirListing,
	usePublicDirSize,
	usePublicViewModeQuery,
	usePublicVisitorSignedIn
} from "@/features/publicLinks/queries/publicLink"
import { DEFAULT_PUBLIC_VIEW_MODE, setPublicViewMode } from "@/features/publicLinks/lib/viewMode"
import { saveSetting } from "@/lib/saveSetting"
import {
	rootCrumb,
	enterCrumb,
	enterResultCrumbs,
	jumpToCrumb,
	toBrowseEntries,
	sortEntries,
	entryKey,
	entryName,
	linkedItemName,
	selectedEntries,
	selectionBytes,
	withoutNestedPicks,
	picksShareName,
	browseSaveItems,
	browseSaveGlyph,
	browseZipItems,
	browseMenuEntries,
	browseSelectionActions,
	DEFAULT_PUBLIC_SORT,
	EMPTY_SELECTION,
	type BrowseActionDescriptor,
	type BrowseActionId,
	type BrowseCrumb,
	type BrowseEntry,
	type BrowseSelection,
	type BrowseSelectionContext
} from "@/features/publicLinks/lib/browse.logic"
import {
	startAnonDirZipDownload,
	startAnonFileDownload,
	startAnonItemsZipDownload,
	type AnonDownloadOutcome,
	type AnonDownloadProgress
} from "@/features/publicLinks/lib/download"
import { toastAnonDownloadFailed, TOO_LARGE_KEYS, type DownloadSubject } from "@/features/publicLinks/lib/downloadFailure"
import { useShownRef } from "@/features/publicLinks/hooks/useShownRef"
import { asErrorDTO, isDirectoryGoneError, type ErrorDTO } from "@/lib/sdk/errors"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { linkFingerprint } from "@/features/publicLinks/lib/queryKey.logic"
import { PagedFileHero } from "@/features/publicLinks/components/pagedFileHero"
import {
	browsePagerList,
	openedTrail,
	pagerEntries,
	type BrowsePagerList,
	type FileEntry
} from "@/features/publicLinks/lib/browsePager.logic"
import { linkReferences } from "@/features/publicLinks/lib/linkReferences"
import { SaveToDriveButton, SaveToDriveDialog } from "@/features/publicLinks/components/saveToDrive"
import { SaveAsArchiveButton } from "@/features/publicLinks/components/publicArchive"
import { BrowseList, type BrowseListHandle, type BrowseResume } from "@/features/publicLinks/components/browseList"
import { Button } from "@/components/ui/button"
import { EmptyMessage } from "@/components/emptyMessage"
import { Progress } from "@/components/ui/progress"
import { Spinner } from "@/components/ui/spinner"
import { PendingState } from "@/components/pendingState"
import { BulkActionButton, SelectionActionBar } from "@/components/selectionActionBar"
import { DownloadTooLargeNote, PublicLinkError } from "@/features/publicLinks/components/publicLinkStates"
import { useIsOnline } from "@/lib/useIsOnline"
import { useElementHeight } from "@/lib/useElementHeight"
import { OUTSIDE_OVERLAYS, useAction } from "@/lib/keymap/useAction"
import { useReportViewing } from "@/features/publicLinks/lib/reportSubject"
import { useLinkSearch } from "@/features/publicLinks/hooks/useLinkSearch"
import type { LinkSearchScope } from "@/features/publicLinks/lib/linkSearch"

// One download at a time, the whole directory's zip ("zip") or a row's file or subdirectory, or the selection ("item").
type DownloadUiState =
	| { status: "idle" }
	| { status: "running"; kind: "zip" | "item"; loaded: number; total: number | null }
	// `forUuid`: the level the download was started on, the only one whose header shows the notice. `subject`: what the
	// too-large note names.
	| { status: "too-large"; forUuid: string; subject: DownloadSubject }
	| { status: "error"; dto: ErrorDTO; forUuid: string }

// Room between the list's last row and the floating bar's top.
const BAR_CLEARANCE_GAP = 8

interface SaveTarget {
	items: AnyItemWithContext[]
	name: string
	glyph: CopyJobGlyph
}

// The directory browse surface: a virtual navigation stack (breadcrumb clicks + folder opens mutate a
// client-side crumb array, the route/hash never change — old-web parity), a sort over the current level's
// already-fetched entries in drive's list or grid view (one choice per browser), a search of the level's whole subtree
// in its place while the field holds a query (lib/linkSearch.ts: listed once, matched in the worker), a selection over
// what is listed, and a flag-gated
// whole-directory zip download. An opened file shows the shared FileHero in-place (same session, password
// carried) rather than hard-navigating to /f/ (which would need a per-file link that does not exist), paging through
// the level's files as listed (pagerEntries), held as they were when it opened.
export function DirectoryBrowser({ info, link }: { info: DirPublicInfo; link: DirPublicLink }) {
	const { t } = useTranslation(["publicLinks", "common", "drive"])
	// The actions' labels are drive's (ACTION_DEFS) or prefixed publicLinks keys.
	const { t: tAction } = useTranslation(["drive", "publicLinks", "common"])
	const isOnline = useIsOnline()
	const [stack, setStack] = useState<BrowseCrumb[]>(() => [rootCrumb(info)])
	const [selected, setSelected] = useState<{ entry: FileEntry; pager: BrowsePagerList } | null>(null)
	const [filter, setFilter] = useState("")
	const [sort, setSort] = useState<DriveSortBy>(DEFAULT_PUBLIC_SORT)
	const [selection, setSelection] = useState<BrowseSelection>(EMPTY_SELECTION)
	const [download, setDownload] = useState<DownloadUiState>({ status: "idle" })
	const [saveTarget, setSaveTarget] = useState<SaveTarget | null>(null)
	// The list unmounts under an opened file; this is where it comes back.
	const [resume, setResume] = useState<BrowseResume | null>(null)
	const listRef = useRef<BrowseListHandle>(null)
	// The floating bar's frame while there is a selection, its height (the bar, its note and its offset) what the list
	// keeps clear at its end.
	const [barFrame, setBarFrame] = useState<HTMLDivElement | null>(null)
	const barHeight = useElementHeight(barFrame)

	const current = stack[stack.length - 1] ?? rootCrumb(info)
	// Asked once for the whole link: its subdirectories and files belong to whoever owns its root. A link
	// with downloads disabled offers no way to take its content, a copy included, so nothing is asked.
	const saveable = useLinkSaveable("directory", link.enableDownload ? info.root.inner.uuid : null)
	const levelRef = useShownRef(current.uuid)
	const listing = usePublicDirListing({ levelUuid: current.uuid, dir: current.dir, link })
	const sizeInfo = usePublicDirSize({ levelUuid: current.uuid, dir: current.dir, link })
	// Archive actions ask nothing of the link's owner: signed in with downloads allowed is enough.
	const signedIn = usePublicVisitorSignedIn().data === true
	const linkScope = linkFingerprint(link)
	const viewModeQuery = usePublicViewModeQuery()
	const viewMode = viewModeQuery.data ?? DEFAULT_PUBLIC_VIEW_MODE
	const { state: search, session: searchSession } = useLinkSearch(link)
	const searching = nameSearchKey(filter).length > 0
	const searchScope: LinkSearchScope = { uuid: current.uuid, dir: current.dir, ancestry: stack.map(crumb => crumb.uuid) }

	// An abuse report names where in the link the visitor is.
	useReportViewing(
		selected === null
			? stack.map(crumb => crumb.name)
			: [
					...stack.map(crumb => crumb.name),
					...openedTrail(selected.entry, selected.pager).map(linkedItemName),
					driveItemName(selected.entry.item)
				]
	)

	// Memoized by hand: the compiler puts it in one scope with what is derived from it below, which would narrow and sort
	// the level again on every change of the selection, the search or the download.
	const sorted = useMemo(() => (listing.data === undefined ? [] : sortEntries(toBrowseEntries(listing.data), sort)), [listing.data, sort])
	// A query's matches come sorted from the worker.
	const visible = searching ? (search.status === "results" ? search.entries : []) : sorted
	const selectedPicks = selectedEntries(visible, selection)
	// What the selection's download, save and size act on: a pick inside a picked directory goes with it.
	const picked = withoutNestedPicks(selectedPicks)
	const pickedBytes = selectionBytes(picked)
	// Picks from different directories of a search sharing a name would overwrite one another at the zip's top. A copy
	// into the drive keeps both (the SDK names the second "name (1)"), so only the zip is refused.
	const pickedNamesClash = picksShareName(picked)
	// What every menu and the selection bar offer (browseSelectionActions).
	const actionContext: BrowseSelectionContext = {
		downloadable: link.enableDownload,
		saveable,
		busy: download.status === "running",
		isOnline
	}
	const selectionActions = browseSelectionActions(selectedPicks, actionContext)

	function clearSelection(): void {
		setSelection(EMPTY_SELECTION)
	}

	// Navigating clears a finished download's notice; a running one keeps its progress.
	function dropDownloadNotice(): void {
		setDownload(prev => (prev.status === "running" ? prev : { status: "idle" }))
	}

	function changeSort(next: DriveSortBy): void {
		setSort(next)

		if (searching) {
			searchSession.search(searchScope, filter, next)
		}
	}

	function openEntry(entry: BrowseEntry): void {
		if (entry.kind === "dir") {
			// A search result's directory is reached down its trail.
			setStack(prev => (entry.trail === undefined ? enterCrumb(prev, entry) : enterResultCrumbs(prev, entry)))
			setFilter("")
			searchSession.reset()
			clearSelection()
			setSelected(null)
			setResume(null)
			dropDownloadNotice()
		} else {
			const key = entryKey(entry)
			const pager = pagerEntries(visible, link.enableDownload)

			setResume({ key, scrollOffset: listRef.current?.scrollOffset() ?? 0 })
			// A file the pager does not step onto opens alone.
			setSelected({ entry, pager: browsePagerList(pager.some(candidate => entryKey(candidate) === key) ? pager : [entry]) })
		}
	}

	// The list comes back on the file last shown when the level lists it (a slideshow's list reaches below it).
	function showEntry(entry: FileEntry, pager?: BrowsePagerList): void {
		const key = entryKey(entry)

		setSelected(prev => (prev === null ? prev : { entry, pager: pager ?? prev.pager }))

		if (visible.some(candidate => entryKey(candidate) === key)) {
			setResume(prev => (prev === null ? prev : { ...prev, key }))
		}
	}

	function jumpTo(index: number): void {
		setStack(prev => jumpToCrumb(prev, index))
		setFilter("")
		searchSession.reset()
		clearSelection()
		setSelected(null)
		setResume(null)
		dropDownloadNotice()
	}

	// `name`: what is being saved, for the toast of a failure that lands with its level no longer on screen. Under a file
	// opened over the level the notice waits for Back.
	function runDownload(
		kind: "zip" | "item",
		subject: DownloadSubject,
		name: string,
		start: (onProgress: AnonDownloadProgress) => Promise<AnonDownloadOutcome>
	): void {
		const forUuid = current.uuid

		setDownload({ status: "running", kind, loaded: 0, total: null })

		void start((loaded, total) => {
			setDownload(prev => (prev.status === "running" ? { ...prev, loaded, total } : prev))
		}).then(outcome => {
			if (outcome.status !== "too-large" && outcome.status !== "error") {
				setDownload({ status: "idle" })
			} else if (levelRef.current !== forUuid) {
				toastAnonDownloadFailed(name, outcome, subject)
				setDownload({ status: "idle" })
			} else {
				setDownload(
					outcome.status === "error" ? { status: "error", dto: outcome.dto, forUuid } : { status: "too-large", forUuid, subject }
				)
			}
		})
	}

	function handleZip(): void {
		runDownload("zip", "directory", current.name, onProgress =>
			startAnonDirZipDownload({ dir: { dir: current.dir, link }, name: current.name, onProgress })
		)
	}

	// Runs an entry of browseSelectionActions on the entries it was built for, from a menu, the bar or a key; a pick inside
	// a picked directory goes with it. One entry downloads as itself (a directory as its zip); more, as one zip named
	// after the level on screen.
	function runBrowseAction(descriptor: BrowseActionDescriptor, chosen: readonly BrowseEntry[]): void {
		const entries = withoutNestedPicks(chosen)
		const [only] = entries

		if (only === undefined || descriptor.enabled === false) {
			return
		}

		if (descriptor.id === "open") {
			openEntry(only)
		} else if (descriptor.id === "saveToDrive") {
			setSaveTarget({ items: browseSaveItems(entries, link), name: entryName(only), glyph: browseSaveGlyph(entries) })
		} else if (entries.length > 1) {
			runDownload("item", "selection", current.name, onProgress =>
				startAnonItemsZipDownload({ items: browseZipItems(entries), link, name: current.name, onProgress })
			)
		} else {
			const name = entryName(only)

			runDownload("item", only.kind === "file" ? "file" : "directory", name, onProgress =>
				only.kind === "file"
					? startAnonFileDownload({ file: only.file, name, size: only.file.size, linkScope, onProgress })
					: startAnonDirZipDownload({ dir: { dir: only.dir, link }, name, onProgress })
			)
		}
	}

	// The selection's own entry `id`, run where the bar offers it enabled; false when there is none to run.
	function runOnSelection(id: BrowseActionId): boolean {
		const descriptor = selectionActions.find(each => each.id === id)

		if (descriptor === undefined) {
			return false
		}

		runBrowseAction(descriptor, selectedPicks)

		return true
	}

	async function applyViewMode(next: DriveViewMode): Promise<void> {
		if (next !== viewMode && (await saveSetting(() => setPublicViewMode(next)))) {
			await viewModeQuery.refetch()
		}
	}

	// A plain click on empty space anywhere in the window drops the selection, as in drive.
	useClickAwayDeselect(selected === null && selection.size > 0, clearSelection)

	// Defs in features/publicLinks/lib/keymap.ts. Every one stands down under a dialog or menu and in a text field.
	// Escape (PagedFileHero's) and Alt+↑ leave an opened file for its directory, Alt+↑ goes up a level from there; / (the
	// filter box's own) and Mod+S act on the directory on screen (the opened file takes its own Mod+S).
	useAction(
		"links.up",
		event => {
			event.preventDefault()

			if (selected !== null) {
				setSelected(null)
			} else if (stack.length > 1) {
				jumpTo(stack.length - 2)
			}
		},
		OUTSIDE_OVERLAYS,
		[selected, stack.length]
	)

	// With a selection, Mod+S and Mod+Shift+S act on it, as its bar and menus show; else on the directory on screen
	// (the header's Save to Cloud Drive takes its key then).
	useAction(
		"links.download",
		event => {
			event.preventDefault()

			if (picked.length > 0) {
				runOnSelection("download")
			} else if (download.status !== "running") {
				handleZip()
			}
		},
		{ ...OUTSIDE_OVERLAYS, enabled: selected === null && link.enableDownload },
		[download.status, current, link, picked, selectedPicks, selectionActions]
	)

	useAction(
		"links.saveToDrive",
		event => {
			event.preventDefault()
			runOnSelection("saveToDrive")
		},
		{ ...OUTSIDE_OVERLAYS, enabled: selected === null && picked.length > 0 && saveable && isOnline },
		[picked, selectedPicks, selectionActions]
	)

	// Drive's own selection keys over the level on screen.
	useAction(
		"drive.selectAll",
		event => {
			event.preventDefault()
			setSelection(new Set(visible.map(entryKey)))
		},
		{ ...OUTSIDE_OVERLAYS, enabled: selected === null && visible.length > 0 },
		[visible]
	)

	useAction("drive.clearSelection", clearSelection, { ...OUTSIDE_OVERLAYS, enabled: selected === null && selection.size > 0 })

	// Drive's own view keys (unbound by default) over the listing.
	useAction(
		"drive.listView",
		event => {
			event.preventDefault()
			void applyViewMode("list")
		},
		{ ...OUTSIDE_OVERLAYS, enabled: selected === null }
	)

	useAction(
		"drive.gridView",
		event => {
			event.preventDefault()
			void applyViewMode("grid")
		},
		{ ...OUTSIDE_OVERLAYS, enabled: selected === null }
	)

	// An opened child file takes over the whole surface (it carries its own back bar); the browse chrome
	// returns when it is dismissed, its list resumed (scroll, cursor, focus) rather than kept mounted out of sight.
	if (selected !== null) {
		return (
			<PagedFileHero
				entry={selected.entry}
				pager={selected.pager}
				onStep={showEntry}
				onPagerReplaced={(pager, entry) => {
					showEntry(entry, pager)
				}}
				onBack={() => {
					setSelected(null)
				}}
				link={link}
				// A search's results: no subdirectories to add to them.
				source={searching ? undefined : { kind: "linked", dir: current.dir, link }}
				downloadEnabled={link.enableDownload}
				linkScope={linkScope}
				saveItem={saveable ? selected.entry.file : undefined}
				siblings={sorted.map(entry => entry.item)}
				references={linkReferences(sorted, link)}
				onTreeListing={searchSession.engage}
			/>
		)
	}

	const summary =
		sizeInfo.data !== undefined
			? t("itemSummary", {
					count: Number(sizeInfo.data.files) + Number(sizeInfo.data.dirs),
					size: formatBytes(Number(sizeInfo.data.size))
				})
			: null
	// The list's pane: the search's results while the field holds a query, else the level's listing.
	const pane = searching
		? search.status === "error"
			? "error"
			: search.status === "results"
				? "ready"
				: "loading"
		: listing.status === "pending"
			? "loading"
			: listing.status === "error"
				? // A subdirectory deleted or moved out of the link meanwhile: no retry brings it back. The top directory's
					// own loss is the link's, which its own screens tell.
					stack.length > 1 && isDirectoryGoneError(asErrorDTO(listing.error))
					? "gone"
					: "error"
				: "ready"
	const downloadNotice =
		download.status !== "idle" && download.status !== "running" && download.forUuid === current.uuid ? download : null

	// Fills the page's main and no more, the list scrolling its rows; with no min-h-0 it stays its content's height
	// where the page has less room than the list's floor, and main scrolls instead.
	return (
		<div className="flex w-full flex-1 flex-col gap-3 px-4 pt-4 pb-3 sm:px-6 sm:pt-6">
			<div className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
				{/* The title, its trail and its summary keep the selection on a click, as the trail's crumbs always have. */}
				<div
					className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5"
					{...KEEP_SELECTION_PROPS}
				>
					<LevelTitle
						stack={stack}
						onJump={jumpTo}
					/>
					{summary !== null && <p className="shrink-0 text-xs text-muted-foreground">{summary}</p>}
				</div>
				<div className="flex flex-wrap items-center gap-2">
					{/* The directory on screen, the link's root or a subdirectory of it. */}
					{saveable ? (
						<SaveToDriveButton
							item={{ dir: current.dir, link }}
							name={current.name}
							glyph="directory"
							compact
							keyEnabled={picked.length === 0}
						/>
					) : null}
					{signedIn && link.enableDownload ? (
						<SaveAsArchiveButton
							item={{ dir: current.dir, link }}
							name={current.name}
							compact
						/>
					) : null}
					{link.enableDownload && (
						<Button
							variant="outline"
							size="sm"
							onClick={handleZip}
							disabled={download.status === "running"}
						>
							{download.status === "running" && download.kind === "zip" ? (
								<Spinner data-icon="inline-start" />
							) : (
								<DownloadIcon data-icon="inline-start" />
							)}
							{download.status === "running" && download.kind === "zip" ? t("preparingDownload") : t("downloadDirectory")}
						</Button>
					)}
				</div>
			</div>

			{download.status === "running" && (
				<Progress
					aria-label={download.kind === "zip" ? t("preparingDownload") : t("downloading")}
					value={download.total !== null && download.total > 0 ? Math.round((download.loaded / download.total) * 100) : null}
				/>
			)}
			{downloadNotice?.status === "too-large" && <DownloadTooLargeNote message={t(TOO_LARGE_KEYS[downloadNotice.subject])} />}
			{downloadNotice?.status === "error" && (
				<p
					role="alert"
					className="text-sm text-destructive"
				>{`${t("downloadFailed")} ${errorLabel(downloadNotice.dto)}`}</p>
			)}

			<div className="flex shrink-0 items-center gap-2">
				<SearchInput
					action="links.filter"
					label={t("filterPlaceholder")}
					value={filter}
					onChange={value => {
						setFilter(value)
						clearSelection()
						searchSession.search(searchScope, value, sort)
					}}
					onClear={() => {
						setFilter("")
						clearSelection()
						searchSession.reset()
					}}
					onFocusList={() => {
						listRef.current?.focusCursor()
					}}
				/>
				<div className="ml-auto flex items-center gap-2">
					{/* The list's column header sorts from sm up, where its Size and Modified columns show; the grid has none. */}
					<div className={viewMode === "list" ? "sm:hidden" : undefined}>
						<SortMenu
							value={sort}
							onChange={changeSort}
						/>
					</div>
					<ViewModeToggle
						value={viewMode}
						onChange={next => {
							void applyViewMode(next)
						}}
					/>
				</div>
			</div>

			{searching && search.status === "listing" ? (
				<div className="flex shrink-0 flex-col gap-1.5">
					<p className="text-xs text-muted-foreground">{t("searchingSubdirectories")}</p>
					<Progress
						aria-label={t("searchingSubdirectories")}
						value={search.total !== null && search.total > 0 ? Math.round((search.loaded / search.total) * 100) : null}
					/>
				</div>
			) : searching && search.status === "results" && search.total > search.entries.length ? (
				<p className="shrink-0 text-xs text-muted-foreground">
					{t("drive:driveSearchShowingOf", { shown: search.entries.length, total: search.total })}
				</p>
			) : null}

			{/* Never below the header and a few rows. Size containment keeps the rows' own height out of the page's: the
			    floor is all the list asks of it. */}
			<div className="relative flex min-h-60 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-background contain-size">
				{pane === "loading" ? (
					<PendingState
						fetchStatus={searching ? "fetching" : listing.fetchStatus}
						size="md"
					/>
				) : pane === "gone" ? (
					<div className="flex flex-1 overflow-y-auto">
						<EmptyMessage
							icon={FolderXIcon}
							title={t("subdirectoryGoneTitle")}
							description={t("subdirectoryGoneBody")}
						>
							<Button
								variant="outline"
								onClick={() => {
									jumpTo(0)
								}}
							>
								{t("subdirectoryGoneBack", { name: stack[0]?.name ?? "" })}
							</Button>
						</EmptyMessage>
					</div>
				) : pane === "error" ? (
					<div className="flex flex-1 overflow-y-auto">
						<PublicLinkError
							onRetry={() => {
								if (searching) {
									searchSession.search(searchScope, filter, sort)
								} else {
									void listing.refetch()
								}
							}}
						/>
					</div>
				) : visible.length === 0 ? (
					<div className="flex flex-1 items-center justify-center overflow-y-auto p-6 text-center text-sm text-muted-foreground">
						{searching ? t("noMatches") : t("emptyDirectory")}
					</div>
				) : (
					<BrowseList
						// Remounted per level, per view and between the listing and a search's results, which lays its rows
						// out anew.
						key={`${current.uuid}:${viewMode}:${searching ? "search" : "listing"}`}
						ref={listRef}
						resume={resume}
						onResumed={() => {
							setResume(null)
						}}
						entries={visible}
						selection={selection}
						onSelectionChange={setSelection}
						sort={sort}
						onSortChange={changeSort}
						viewMode={viewMode}
						linkScope={linkScope}
						onOpen={openEntry}
						menuFor={entry => {
							const entries = browseMenuEntries(entry, selectedPicks, selection)

							return { entries, descriptors: browseSelectionActions(entries, actionContext) }
						}}
						onAction={runBrowseAction}
						bottomInset={selectedPicks.length > 0 && barHeight > 0 ? barHeight + BAR_CLEARANCE_GAP : 0}
					/>
				)}
				{/* The selection bar floats over the card's bottom centre, as drive's does, and leaves the list its size;
				    the list pads its end by the bar's height so its last rows scroll clear of it. Only the bar and its note
				    take pointer events. */}
				{selectedPicks.length > 0 ? (
					<div
						ref={setBarFrame}
						className="pointer-events-none absolute inset-x-4 bottom-0 z-10 flex flex-col items-center gap-1.5 pb-5 sm:inset-x-6 sm:pb-6"
					>
						{link.enableDownload && pickedNamesClash ? (
							<p
								className="pointer-events-auto rounded-md border bg-popover px-2 py-1 text-center text-xs text-muted-foreground shadow-sm"
								{...KEEP_SELECTION_PROPS}
							>
								{t("selectionNamesClash")}
							</p>
						) : null}
						<SelectionActionBar
							count={selectedPicks.length}
							countLabel={
								pickedBytes === null
									? undefined
									: t("selectedSummary", { count: selectedPicks.length, size: formatBytes(Number(pickedBytes)) })
							}
							clearKbdAction="drive.clearSelection"
							onClear={clearSelection}
						>
							{selectionActions.map(descriptor => (
								<BulkActionButton
									key={descriptor.id}
									icon={descriptor.icon}
									label={tAction(descriptor.labelKey)}
									disabled={descriptor.enabled === false}
									disabledReason={
										descriptor.disabledReasonKey === undefined ? undefined : tAction(descriptor.disabledReasonKey)
									}
									kbdAction={descriptor.kbdAction}
									onClick={() => {
										runBrowseAction(descriptor, selectedPicks)
									}}
								/>
							))}
						</SelectionActionBar>
					</div>
				) : null}
			</div>

			{saveTarget !== null ? (
				<SaveToDriveDialog
					items={saveTarget.items}
					name={saveTarget.name}
					glyph={saveTarget.glyph}
					onClose={() => {
						setSaveTarget(null)
					}}
				/>
			) : null}
		</div>
	)
}

// The level's name as the page's heading, once: at the root alone, below it at the end of the trail of the levels above,
// each a way back.
function LevelTitle({ stack, onJump }: { stack: BrowseCrumb[]; onJump: (index: number) => void }) {
	const { t } = useTranslation("publicLinks")
	const current = stack[stack.length - 1]

	if (current === undefined) {
		return null
	}

	if (stack.length === 1) {
		return <h1 className="max-w-full min-w-0 truncate text-lg font-semibold">{current.name}</h1>
	}

	return (
		<nav
			aria-label={t("publicLinksBreadcrumbLabel")}
			className="flex min-w-0 flex-wrap items-baseline gap-1 text-sm text-muted-foreground"
		>
			{stack.slice(0, -1).map((crumb, index) => (
				<span
					key={crumb.uuid}
					className="flex items-baseline gap-1"
				>
					<button
						type="button"
						onClick={() => {
							onJump(index)
						}}
						className="max-w-[10rem] truncate rounded-md px-1 focus-ring-row transition-colors outline-none hover:text-foreground"
					>
						{crumb.name}
					</button>
					<ChevronRightIcon className="size-3.5 shrink-0 self-center" />
				</span>
			))}
			<h1
				aria-current="location"
				className="max-w-full min-w-0 truncate pl-1 text-lg font-semibold text-foreground"
			>
				{current.name}
			</h1>
		</nav>
	)
}
