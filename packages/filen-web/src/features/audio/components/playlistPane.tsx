import { useId, useLayoutEffect, useRef, useState, type DragEvent } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { useVirtualList } from "@/lib/virtualList"
import { formatBytes, formatSecondsToMediaClock } from "@filen/shared"
import {
	AudioLinesIcon,
	GripVerticalIcon,
	ListEndIcon,
	ListStartIcon,
	MoreHorizontalIcon,
	MusicIcon,
	PlayIcon,
	PlusIcon,
	ShuffleIcon,
	XIcon
} from "lucide-react"
import {
	movePlaylistTrackAction,
	playlistFileTrack,
	removeTracksFromPlaylistAction,
	reorderPlaylistFileAction
} from "@/features/audio/lib/playlists"
import { queueTracks } from "@/features/audio/lib/queueActions"
import { AddPlaylistTracksDialog } from "@/features/audio/components/addPlaylistTracksDialog"
import { PlaylistArtwork } from "@/features/audio/components/playlistArtwork"
import { PlaylistMenuContent } from "@/features/audio/components/playlistMenu"
import { startPlaylist, startShuffledPlaylist } from "@/features/audio/lib/playlistPlayback"
import { useAudioStore } from "@/features/audio/store/useAudioStore"
import { isTrackReorderDrag, TRACK_DRAG_TYPE } from "@/features/audio/lib/trackDnd"
import { useKnownCoverUrl, useTrackMetadata } from "@/features/audio/hooks/useTrackMetadata"
import { trackDisplayTitle } from "@/features/audio/lib/trackTags.logic"
import { getTrackTags } from "@/features/audio/store/useTrackTagsStore"
import { runBulkActivity } from "@/lib/activity/activity"
import { activityKeys } from "@/lib/activity/activity.logic"
import type { Playlist, PlaylistFile } from "@filen/shared"
import { formatRelativeTime } from "@/lib/relativeTime"
import { useNowMinute } from "@/lib/useNowMinute"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { useIsOnline } from "@/lib/useIsOnline"
import { cn } from "@filen/shared"
import { Button } from "@/components/ui/button"
import { KeyTooltip } from "@/lib/keymap/kbdHints"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { LazyTooltip } from "@/components/lazyTooltip"
import { Spinner } from "@/components/ui/spinner"
import { REVEAL_CLASS } from "@/components/rowReveal"
import { Skeleton } from "@/components/ui/skeleton"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle, EmptyDescription } from "@/components/ui/empty"
import { ignoredUnderOverlays, OUTSIDE_OVERLAYS, useAction } from "@/lib/keymap/useAction"
import { TRACK_ROW_ATTRIBUTE, trackUuidOf } from "@/features/audio/lib/playlistKeys.logic"
import type { Options } from "react-hotkeys-hook"

// The track moves fire only with focus in a track row, and stand down under any dialog or menu.
const TRACK_ROW_KEYS: Options = {
	ignoreEventWhen: event => ignoredUnderOverlays(event) || trackUuidOf(event.target) === null
}

// Fixed row height (a 36px cover plus the cell padding), so the virtualizer never has to measure a row.
const TRACK_ROW_HEIGHT = 48
const TRACK_ROW_OVERSCAN = 8
const INITIAL_VIEWPORT_HEIGHT = 800
// Every column, the ones hidden at narrow widths included, so a spacer row always spans the table.
const TRACK_COLUMN_COUNT = 6

// A track moved by drag, in the words its activity toast uses (locales/en/audio.ts, "Activity toasts").
const PLAYLIST_TRACK_MOVE = activityKeys("audio:playlistTrackMove")

// Runs a track's move, by drag or by key. The row only moves once the save lands, so the wait shows as an activity;
// `write` resolves whether there was anything to move, and one that moved nothing leaves no result behind. Resolves
// once the row has moved.
function moveTrack(playlist: Playlist, movedUuid: string, write: () => Promise<boolean>): Promise<unknown> {
	const moved = playlist.files.find(entry => entry.uuid === movedUuid)

	if (moved === undefined) {
		return Promise.resolve()
	}

	return runBulkActivity({
		items: [moved],
		keys: PLAYLIST_TRACK_MOVE,
		name: entry => trackDisplayTitle(getTrackTags(entry.uuid), entry.name),
		run: async entries => ({ succeeded: (await write()) ? entries : [], failed: [] })
	})
}

// The selected playlist, inline in the /playlists main pane: a hero (artwork, name as the page's h1,
// meta, Play/Shuffle/Add tracks/⋯) over its track table. Play-from-row keeps mobile's semantics
// (replaces the queue positioned at that row), drag-reorder is trackDnd.ts's native HTML5 idiom, and
// `playlist` is always the live query-cache copy, so every mutation's confirm-then-patch lands here
// without optimistic state of its own. The table is virtualized: only rows on screen mount, and only a
// mounted row reads its track's tags.
export function PlaylistPane({ playlist }: { playlist: Playlist }) {
	const { t } = useTranslation("audio")
	const headingId = useId()
	const isOnline = useIsOnline()
	const [addOpen, setAddOpen] = useState(false)
	const [scrollElement, setScrollElement] = useState<HTMLElement | null>(null)
	const [headerElement, setHeaderElement] = useState<HTMLElement | null>(null)
	// One primitive for the whole table, so only a track change re-renders it (never playback progress).
	const currentTrackUuid = useAudioStore(state => state.queue[state.currentIndex]?.uuid ?? null)
	const heroCoverUrl = useKnownCoverUrl(playlist.files[0])

	// Def in features/audio/lib/playlistKeymap.ts: the Add tracks button's, under its gate.
	useAction(
		"playlists.addTracks",
		() => {
			setAddOpen(true)
		},
		{ ...OUTSIDE_OVERLAYS, enabled: isOnline },
		[isOnline]
	)
	const hasTracks = playlist.files.length > 0
	const totalSize = playlist.files.reduce((sum, file) => sum + file.size, 0)

	return (
		<section
			ref={setScrollElement}
			aria-labelledby={headingId}
			className="flex min-h-0 flex-1 scrollbar-gutter-stable flex-col overflow-y-auto"
		>
			<header
				ref={setHeaderElement}
				className="flex flex-col gap-5 px-6 pt-8 pb-6 sm:flex-row sm:items-end"
			>
				<PlaylistArtwork
					uuid={playlist.uuid}
					coverUrl={heroCoverUrl}
					className="size-32 rounded-2xl shadow-sm sm:size-40"
					iconClassName="size-12 sm:size-14"
				/>
				<div className="flex min-w-0 flex-1 flex-col gap-1">
					<p className="text-xs font-medium text-muted-foreground">{t("playlistEyebrow")}</p>
					<h1
						id={headingId}
						title={playlist.name}
						className="truncate text-2xl font-semibold tracking-tight sm:text-3xl"
					>
						{playlist.name}
					</h1>
					<p className="truncate text-sm text-muted-foreground">
						{t("playlistTrackCount", { count: playlist.files.length })} · {formatBytes(totalSize)} ·{" "}
						<PlaylistUpdated updated={playlist.updated} />
					</p>
					<div className="mt-3 flex flex-wrap items-center gap-2">
						<KeyTooltip
							action="playlists.play"
							label={t("play")}
						>
							<Button
								disabled={!hasTracks}
								onClick={() => {
									startPlaylist(playlist, 0)
								}}
							>
								<PlayIcon />
								{t("play")}
							</Button>
						</KeyTooltip>
						<KeyTooltip
							action="playlists.shuffle"
							label={t("shufflePlay")}
						>
							<Button
								variant="outline"
								disabled={!hasTracks}
								onClick={() => {
									startShuffledPlaylist(playlist)
								}}
							>
								<ShuffleIcon />
								{t("shufflePlay")}
							</Button>
						</KeyTooltip>
						<KeyTooltip
							action="playlists.addTracks"
							label={t("addTracks")}
						>
							<Button
								variant="outline"
								disabled={!isOnline}
								onClick={() => {
									setAddOpen(true)
								}}
							>
								<PlusIcon />
								{t("addTracks")}
							</Button>
						</KeyTooltip>
						<DropdownMenu>
							<Tooltip>
								<TooltipTrigger
									render={
										<DropdownMenuTrigger
											render={
												<Button
													variant="ghost"
													size="icon"
													aria-label={t("playlistItemMenuTrigger")}
												>
													<MoreHorizontalIcon />
												</Button>
											}
										/>
									}
								/>
								<TooltipContent>{t("playlistItemMenuTrigger")}</TooltipContent>
							</Tooltip>
							<PlaylistMenuContent
								playlist={playlist}
								playback={false}
							/>
						</DropdownMenu>
					</div>
				</div>
			</header>
			<div className="px-4 pb-6">
				{!hasTracks ? (
					<Empty className="border-none p-10">
						<EmptyHeader>
							<EmptyMedia>
								<MusicIcon />
							</EmptyMedia>
							<EmptyTitle>{t("playlistTracksEmptyTitle")}</EmptyTitle>
							<EmptyDescription>{t("playlistTracksEmptyBody")}</EmptyDescription>
						</EmptyHeader>
					</Empty>
				) : (
					<table
						aria-rowcount={playlist.files.length + 1}
						className="w-full table-fixed border-separate border-spacing-0 text-sm"
					>
						<thead className="sticky top-0 z-10 bg-card text-xs text-muted-foreground">
							<tr aria-rowindex={1}>
								<th
									scope="col"
									className="w-8 border-b border-border py-2 text-center font-normal sm:w-10"
								>
									{t("trackColumnNumber")}
								</th>
								<th
									scope="col"
									className="border-b border-border px-2 py-2 text-left font-normal"
								>
									{t("trackColumnTitle")}
								</th>
								<th
									scope="col"
									className="hidden w-[30%] border-b border-border px-2 py-2 text-left font-normal md:table-cell"
								>
									{t("trackColumnAlbum")}
								</th>
								<th
									scope="col"
									// On a phone the title needs the room of this one, the cover and the remove button (the row's menu has it).
									className="hidden w-16 border-b border-border px-2 py-2 text-right font-normal sm:table-cell"
								>
									{t("trackColumnDuration")}
								</th>
								<th
									scope="col"
									className="hidden w-24 border-b border-border px-2 py-2 text-right font-normal lg:table-cell"
								>
									{t("trackColumnSize")}
								</th>
								<th
									scope="col"
									className="w-10 border-b border-border sm:w-18"
								>
									<span className="sr-only">{t("trackColumnActions")}</span>
								</th>
							</tr>
						</thead>
						<TrackTableBody
							playlist={playlist}
							scrollElement={scrollElement}
							headerElement={headerElement}
							currentTrackUuid={currentTrackUuid}
							disabled={!isOnline}
						/>
					</table>
				)}
			</div>
			{addOpen ? (
				<AddPlaylistTracksDialog
					playlist={playlist}
					onClose={() => {
						setAddOpen(false)
					}}
				/>
			) : null}
		</section>
	)
}

// The virtualized rows, in their own component, so the renders a scroll causes stay here; each row (with props that
// stay stable across scrolls) re-renders only when its own state changes.
function TrackTableBody({
	playlist,
	scrollElement,
	headerElement,
	currentTrackUuid,
	disabled
}: {
	playlist: Playlist
	scrollElement: HTMLElement | null
	headerElement: HTMLElement | null
	currentTrackUuid: string | null
	disabled: boolean
}) {
	// The tracks whose removal is running; one settling never ends another's spinner.
	const [removingUuids, setRemovingUuids] = useState<ReadonlySet<string>>(() => new Set())
	const [dragOverIndex, setDragOverIndex] = useState<number | null>(null)
	const tbodyRef = useRef<HTMLTableSectionElement | null>(null)

	function setRemoving(uuid: string, running: boolean): void {
		setRemovingUuids(prev => {
			const next = new Set(prev)

			if (running) {
				next.add(uuid)
			} else {
				next.delete(uuid)
			}

			return next
		})
	}

	// Defs in features/audio/lib/playlistKeymap.ts: the keyboard's drag, on the track whose row holds focus. Scoped to
	// this table and stopped here, so nothing bound to the same keys further up runs as well.
	function handleMoveKey(event: KeyboardEvent, step: -1 | 1): void {
		event.preventDefault()
		event.stopPropagation()

		const uuid = trackUuidOf(event.target)

		if (disabled || uuid === null) {
			return
		}

		// By step, not by the neighbour shown here: an earlier press may still be saving.
		void moveTrack(playlist, uuid, async () => (await movePlaylistTrackAction(playlist, uuid, step)) !== null).then(() => {
			// A reorder can take focus with the row React moved; give it back once the move has rendered.
			requestAnimationFrame(() => {
				if (document.activeElement === null || document.activeElement === document.body) {
					tbodyRef.current?.querySelector<HTMLElement>(`tr[${TRACK_ROW_ATTRIBUTE}="${CSS.escape(uuid)}"] button`)?.focus()
				}
			})
		})
	}

	const moveUpRef = useAction(
		"playlists.moveTrackUp",
		event => {
			handleMoveKey(event, -1)
		},
		{ ...TRACK_ROW_KEYS, enabled: !disabled },
		[playlist, disabled]
	)
	const moveDownRef = useAction(
		"playlists.moveTrackDown",
		event => {
			handleMoveKey(event, 1)
		},
		{ ...TRACK_ROW_KEYS, enabled: !disabled },
		[playlist, disabled]
	)
	// One ref for the body: the layout measure below reads it, and both moves listen on it.
	const setTbody = (element: HTMLTableSectionElement | null) => {
		tbodyRef.current = element

		const releaseUp = moveUpRef(element)
		const releaseDown = moveDownRef(element)

		return () => {
			tbodyRef.current = null

			if (typeof releaseUp === "function") {
				releaseUp()
			}

			if (typeof releaseDown === "function") {
				releaseDown()
			}
		}
	}
	// Where the first row sits within the scrolled content (hero plus table head), so the virtualizer
	// measures rows from there. Re-measured when the hero reflows (a wrapping name, a narrow window).
	const [rowsOffset, setRowsOffset] = useState(0)
	const list = useVirtualList({
		count: playlist.files.length,
		getScrollElement: () => scrollElement,
		estimateSize: () => TRACK_ROW_HEIGHT,
		overscan: TRACK_ROW_OVERSCAN,
		scrollMargin: rowsOffset,
		getItemKey: index => playlist.files[index]?.uuid ?? index,
		// Rows to render before the scroller has been measured (first paint, and jsdom, which never lays out).
		initialRect: { width: 0, height: INITIAL_VIEWPORT_HEIGHT }
	})
	const virtualRows = list.virtualItems
	const firstRow = virtualRows.at(0)
	const lastRow = virtualRows.at(-1)
	const paddingTop = firstRow !== undefined ? firstRow.start - rowsOffset : 0
	const paddingBottom = lastRow !== undefined ? list.totalSize - (lastRow.end - rowsOffset) : 0

	useLayoutEffect(() => {
		const tbody = tbodyRef.current

		if (scrollElement === null || headerElement === null || tbody === null) {
			return
		}

		const scroller = scrollElement

		function measure(): void {
			if (tbody === null) {
				return
			}

			setRowsOffset(tbody.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop)
		}

		measure()

		const observer = new ResizeObserver(measure)

		observer.observe(headerElement)

		return () => {
			observer.disconnect()
		}
	}, [scrollElement, headerElement])

	return (
		<tbody ref={setTbody}>
			{paddingTop > 0 ? (
				<tr aria-hidden="true">
					<td
						colSpan={TRACK_COLUMN_COUNT}
						style={{ height: paddingTop }}
					/>
				</tr>
			) : null}
			{virtualRows.map(virtualRow => {
				const file = playlist.files[virtualRow.index]

				if (!file) {
					return null
				}

				return (
					<TrackRow
						key={file.uuid}
						playlist={playlist}
						file={file}
						index={virtualRow.index}
						playing={file.uuid === currentTrackUuid}
						dragOver={dragOverIndex === virtualRow.index}
						removing={removingUuids.has(file.uuid)}
						disabled={disabled}
						setRemoving={setRemoving}
						setDragOverIndex={setDragOverIndex}
					/>
				)
			})}
			{paddingBottom > 0 ? (
				<tr aria-hidden="true">
					<td
						colSpan={TRACK_COLUMN_COUNT}
						style={{ height: paddingBottom }}
					/>
				</tr>
			) : null}
		</tbody>
	)
}

// Its own component so the minute tick re-renders this label, not the whole pane.
function PlaylistUpdated({ updated }: { updated: number }) {
	const { t } = useTranslation("audio")
	const { t: tCommon } = useTranslation("common")
	const now = useNowMinute()

	return t("playlistUpdated", { time: formatRelativeTime(updated, tCommon, now, { inline: true }) })
}

interface TrackRowProps {
	playlist: Playlist
	file: PlaylistFile
	index: number
	playing: boolean
	dragOver: boolean
	removing: boolean
	disabled: boolean
	setRemoving: (uuid: string, running: boolean) => void
	setDragOverIndex: (index: number | null) => void
}

// Its handlers are built here from stable props (the live playlist, the body's state setters), so a
// scroll that re-renders the body leaves every row whose own props did not change untouched.
function TrackRow({ playlist, file, index, playing, dragOver, removing, disabled, setRemoving, setDragOverIndex }: TrackRowProps) {
	const { t } = useTranslation("audio")
	const { record, pending, coverUrl } = useTrackMetadata(file)
	const title = trackDisplayTitle(record, file.name)
	// Painted per cell: a <tr> takes neither a rounded corner nor, under border-separate, a reliable
	// background of its own.
	const cellClass = cn("py-1.5 transition-colors", dragOver ? "bg-accent" : "group-hover/trow:bg-accent/50")

	async function handleRemove(): Promise<void> {
		setRemoving(file.uuid, true)

		try {
			await removeTracksFromPlaylistAction(playlist, [file.uuid])
		} catch (error) {
			toast.error(errorLabel(error))
		}

		setRemoving(file.uuid, false)
	}

	function handleReorder(movedUuid: string): void {
		if (movedUuid === file.uuid) {
			return
		}

		void moveTrack(playlist, movedUuid, async () => (await reorderPlaylistFileAction(playlist, movedUuid, file.uuid)) !== null)
	}

	function handleDragLeave(): void {
		setDragOverIndex(null)
	}

	// The payload is the dragged track's uuid, not its row index: the list can re-render mid-drag (an
	// earlier reorder's save landing) and shift every index under the pointer.
	function handleDragStart(event: DragEvent<HTMLTableRowElement>): void {
		event.dataTransfer.effectAllowed = "move"
		event.dataTransfer.setData(TRACK_DRAG_TYPE, file.uuid)
	}

	function handleDragOver(event: DragEvent<HTMLTableRowElement>): void {
		if (!isTrackReorderDrag(event.dataTransfer)) {
			return
		}

		event.preventDefault()
		setDragOverIndex(index)
	}

	function handleDrop(event: DragEvent<HTMLTableRowElement>): void {
		if (!isTrackReorderDrag(event.dataTransfer)) {
			return
		}

		event.preventDefault()
		handleDragLeave()

		const movedUuid = event.dataTransfer.getData(TRACK_DRAG_TYPE)

		if (movedUuid !== "") {
			handleReorder(movedUuid)
		}
	}

	return (
		<tr
			aria-rowindex={index + 2}
			data-track-uuid={file.uuid}
			draggable={!disabled}
			onDragStart={handleDragStart}
			onDragEnd={handleDragLeave}
			onDragOver={handleDragOver}
			onDragLeave={handleDragLeave}
			onDrop={handleDrop}
			className="group/trow h-12"
		>
			<td className={cn(cellClass, "rounded-l-xl text-center text-xs text-muted-foreground tabular-nums")}>
				{/* The index doubles as the drag handle: it turns into a grip under the pointer. */}
				<span className={cn("inline-flex size-4 items-center justify-center", !disabled && "group-hover/trow:hidden")}>
					{playing ? (
						<>
							<AudioLinesIcon
								aria-hidden="true"
								className="size-4 text-primary"
							/>
							<span className="sr-only">{t("trackNowPlaying")}</span>
						</>
					) : (
						index + 1
					)}
				</span>
				{disabled ? null : (
					<GripVerticalIcon
						aria-hidden="true"
						className="mx-auto hidden size-4 cursor-grab group-hover/trow:block"
					/>
				)}
			</td>
			<td className={cellClass}>
				<button
					type="button"
					className="flex w-full min-w-0 items-center gap-3 rounded-lg px-2 text-left focus-ring-row outline-none"
					onClick={() => {
						startPlaylist(playlist, index)
					}}
				>
					<span className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-md bg-muted text-muted-foreground max-sm:hidden">
						{coverUrl ? (
							<img
								src={coverUrl}
								alt=""
								className="size-full object-cover thumbnail-range"
							/>
						) : (
							<MusicIcon
								aria-hidden="true"
								className="size-4"
							/>
						)}
					</span>
					<span className="flex min-w-0 flex-1 flex-col">
						<span
							title={title}
							className={cn("truncate leading-5", playing && "font-medium text-primary")}
						>
							{title}
						</span>
						{pending ? (
							<Skeleton className="mt-1 h-3 w-24" />
						) : (
							<span className="truncate text-xs leading-4 text-muted-foreground">{record?.artist ?? t("unknownArtist")}</span>
						)}
					</span>
				</button>
			</td>
			<td className={cn(cellClass, "hidden px-2 text-muted-foreground md:table-cell")}>
				{pending ? (
					<Skeleton className="h-3 w-24" />
				) : (
					<span
						title={record?.album ?? undefined}
						className="block truncate"
					>
						{record?.album}
					</span>
				)}
			</td>
			<td className={cn(cellClass, "hidden px-2 text-right text-xs text-muted-foreground tabular-nums sm:table-cell")}>
				{pending ? (
					<Skeleton className="ml-auto h-3 w-8" />
				) : record?.durationSec !== null && record?.durationSec !== undefined ? (
					formatSecondsToMediaClock(record.durationSec)
				) : null}
			</td>
			<td className={cn(cellClass, "hidden px-2 text-right text-xs text-muted-foreground tabular-nums lg:table-cell")}>
				{formatBytes(file.size)}
			</td>
			<td className={cn(cellClass, "rounded-r-xl pr-1 text-right")}>
				<DropdownMenu>
					<LazyTooltip label={t("trackMenuTrigger")}>
						<DropdownMenuTrigger
							render={
								<Button
									variant="ghost"
									size="icon-xs"
									aria-label={t("trackMenuTrigger")}
									className={cn(REVEAL_CLASS.trow, "transition-opacity")}
								>
									<MoreHorizontalIcon />
								</Button>
							}
						/>
					</LazyTooltip>
					<DropdownMenuContent align="end">
						<DropdownMenuItem
							onClick={() => {
								queueTracks([playlistFileTrack(file)], "next")
							}}
						>
							<ListStartIcon />
							{t("playNext")}
						</DropdownMenuItem>
						<DropdownMenuItem
							onClick={() => {
								queueTracks([playlistFileTrack(file)], "end")
							}}
						>
							<ListEndIcon />
							{t("addToQueue")}
						</DropdownMenuItem>
						<DropdownMenuItem
							className="sm:hidden"
							disabled={disabled || removing}
							onClick={() => {
								void handleRemove()
							}}
						>
							<XIcon />
							{t("removeFromPlaylist")}
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
				<LazyTooltip label={t("removeFromPlaylist")}>
					<Button
						variant="ghost"
						size="icon-xs"
						aria-label={t("removeFromPlaylist")}
						disabled={disabled || removing}
						className={cn(REVEAL_CLASS.trow, "transition-opacity max-sm:hidden", removing && "opacity-100")}
						onClick={() => {
							void handleRemove()
						}}
					>
						{removing ? <Spinner className="size-3.5" /> : <XIcon />}
					</Button>
				</LazyTooltip>
			</td>
		</tr>
	)
}
