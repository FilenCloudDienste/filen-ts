import { useEffect, useRef, useState, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { focusWhenMounted } from "@/lib/focusWhenMounted"
import { defaultRangeExtractor } from "@tanstack/virtual-core"
import { useVirtualList, withActiveRow } from "@/lib/virtualList"
import { CheckIcon, XIcon } from "lucide-react"
import { deriveWatchState, itemKey, type ItemRec, type WatchStateDoc } from "@filen/shared/videos"
import { cn } from "@filen/shared"
import { Button } from "@/components/ui/button"
import { MediaTooltip } from "@/components/media/video/stageButton"
import { STAGE_POPUP_TONE_CLASS, useRestoreStageFocus } from "@/components/media/video/stageContext"
import { anyVersionPlayed, episodeCode, type WatchItemTarget } from "@/features/videos/lib/player/watchTarget.logic"

// The episodes side sheet: seasons as toggle buttons, the season's episodes as a virtualized list with progress,
// all from the local index and the watch state already in memory. Picking one plays it on the same element. EpisodeRows
// holds the virtualized list, so the renders a scroll causes stay there.

const ROW_HEIGHT = 56
// Frames a row may take to mount before focus goes to the close button.
const FOCUS_FRAMES = 3

export function EpisodesPanel({
	episodes,
	currentKey,
	currentSeason,
	doc,
	onPick,
	onClose
}: {
	episodes: readonly WatchItemTarget[]
	currentKey: string
	// The playing episode's own: it may have left the title, and `episodes` with it.
	currentSeason: number | null
	doc: WatchStateDoc
	onPick: (target: WatchItemTarget) => void
	onClose: () => void
}) {
	const { t } = useTranslation(["videos", "common"])
	const seasons = [...new Set(episodes.map(episode => episode.episode?.season ?? 1))]
	const [season, setSeason] = useState(currentSeason !== null && seasons.includes(currentSeason) ? currentSeason : (seasons[0] ?? 1))
	const rows = episodes.filter(episode => (episode.episode?.season ?? 1) === season)
	const panelRef = useRef<HTMLDivElement>(null)
	const closeRef = useRef<HTMLButtonElement>(null)

	useRestoreStageFocus()

	return (
		<div
			ref={panelRef}
			role="dialog"
			aria-label={t("playerEpisodes")}
			className={cn(
				"absolute inset-y-0 right-0 z-10 flex w-[min(24rem,100%)] flex-col gap-2 rounded-l-3xl py-4 pr-[max(0.75rem,env(safe-area-inset-right))] pl-3",
				STAGE_POPUP_TONE_CLASS
			)}
			onKeyDown={event => {
				if (event.key === "Escape") {
					event.preventDefault()
					event.stopPropagation()
					onClose()
				} else if (event.key !== "Tab") {
					event.stopPropagation()
				}
			}}
		>
			<div className="flex items-center justify-between px-1">
				<h2 className="text-base font-semibold">{t("playerEpisodes")}</h2>
				<MediaTooltip label={t("common:close")}>
					<Button
						ref={closeRef}
						variant="ghost"
						size="icon-sm"
						aria-label={t("common:close")}
						onClick={onClose}
					>
						<XIcon />
					</Button>
				</MediaTooltip>
			</div>
			{seasons.length > 1 ? (
				<div
					role="group"
					aria-label={t("detailSeasons")}
					className="flex gap-1 overflow-x-auto px-1 pb-1"
				>
					{seasons.map(number => (
						<Button
							key={number}
							aria-pressed={number === season}
							variant={number === season ? "secondary" : "ghost"}
							size="xs"
							className="rounded-full"
							onClick={() => {
								setSeason(number)
							}}
						>
							{number === 0 ? t("playerSpecials") : t("playerSeason", { number })}
						</Button>
					))}
				</div>
			) : null}
			<EpisodeRows
				rows={rows}
				season={season}
				currentKey={currentKey}
				doc={doc}
				panelRef={panelRef}
				closeRef={closeRef}
				onPick={onPick}
			/>
		</div>
	)
}

function EpisodeRows({
	rows,
	season,
	currentKey,
	doc,
	panelRef,
	closeRef,
	onPick
}: {
	rows: readonly WatchItemTarget[]
	season: number
	currentKey: string
	doc: WatchStateDoc
	panelRef: RefObject<HTMLDivElement | null>
	closeRef: RefObject<HTMLButtonElement | null>
	onPick: (target: WatchItemTarget) => void
}) {
	const scrollRef = useRef<HTMLDivElement>(null)
	// The panel may open with focus on the playing episode, before its row reports it.
	const [focusedKey, setFocusedKey] = useState(currentKey)
	const currentIndex = rows.findIndex(episode => episode.key === currentKey)
	const focusedIndex = focusedKey === currentKey ? currentIndex : rows.findIndex(episode => episode.key === focusedKey)
	const list = useVirtualList({
		count: rows.length,
		getScrollElement: () => scrollRef.current,
		estimateSize: () => ROW_HEIGHT,
		overscan: 6,
		// Focus, and the panel's keys with it, would go with an unmounted row.
		rangeExtractor: range => withActiveRow(defaultRangeExtractor(range), focusedIndex, range.count)
	})

	// A season without the playing episode starts at its top, not at the previous season's offset.
	useEffect(() => {
		if (currentIndex >= 0) {
			list.handle.scrollToIndex(currentIndex, { align: "center" })
		} else if (scrollRef.current !== null) {
			scrollRef.current.scrollTop = 0
		}
	}, [season, currentIndex, list.handle])

	// The panel takes focus as it opens: the shown season's button, or with one season the playing episode, whose row
	// mounts once the list has its size and offset.
	useEffect(() => {
		focusWhenMounted(
			list.handle,
			() => panelRef.current?.querySelector<HTMLElement>("[aria-current='true'], [aria-pressed='true']"),
			FOCUS_FRAMES,
			{
				preventScroll: true,
				fallback: () => (panelRef.current?.contains(document.activeElement) === true ? null : closeRef.current)
			}
		)
	}, [season, list.handle, panelRef, closeRef])

	return (
		<div
			ref={scrollRef}
			className="min-h-0 flex-1 scrollbar-gutter-stable overflow-y-auto"
		>
			<ul
				className="relative w-full"
				style={{ height: list.totalSize }}
			>
				{list.virtualItems.map(row => {
					const episode = rows[row.index]

					return episode === undefined ? null : (
						<EpisodeRow
							key={episode.key}
							episode={episode}
							rec={doc.items[itemKey(episode.key)]}
							played={anyVersionPlayed(doc, episode)}
							playing={episode.key === currentKey}
							top={row.start}
							onFocus={setFocusedKey}
							onPick={onPick}
						/>
					)
				})}
			</ul>
		</div>
	)
}

function EpisodeRow({
	episode,
	rec,
	played,
	playing,
	top,
	onFocus,
	onPick
}: {
	episode: WatchItemTarget
	rec: ItemRec | undefined
	// Watched in any version; the progress is this version's own.
	played: boolean
	playing: boolean
	top: number
	onFocus: (key: string) => void
	onPick: (target: WatchItemTarget) => void
}) {
	const { t } = useTranslation("videos")
	const info = episode.episode

	if (info === null) {
		return null
	}

	const first = episode.parts[0]?.file
	const state =
		first === undefined
			? null
			: deriveWatchState({ rec, file: { uuid: first.uuid, size: first.size, stacked: episode.parts.length > 1 } })
	const progress = state !== null && state.inProgress && state.durationSec > 0 ? state.positionSec / state.durationSec : null

	return (
		<li
			className="absolute inset-x-0"
			style={{ top, height: ROW_HEIGHT }}
		>
			<button
				type="button"
				aria-current={playing}
				className={cn(
					"flex size-full items-center gap-3 rounded-xl px-2 text-left outline-none hover:bg-white/10 focus-visible:bg-white/10 focus-visible:ring-2 focus-visible:ring-white/40",
					playing && "bg-white/10"
				)}
				onFocus={() => {
					onFocus(episode.key)
				}}
				onClick={() => {
					if (!playing) {
						onPick(episode)
					}
				}}
			>
				<span className="w-14 shrink-0 text-xs text-muted-foreground tabular-nums">{episodeCode(info)}</span>
				<span className="flex min-w-0 flex-1 flex-col gap-1">
					<span className="truncate text-sm">{info.title.length > 0 ? info.title : episodeCode(info)}</span>
					{progress === null ? null : (
						<span className="h-0.5 w-full overflow-hidden rounded-full bg-white/20">
							<span
								className="block h-full origin-left bg-white"
								style={{ transform: `scaleX(${String(progress)})` }}
							/>
						</span>
					)}
				</span>
				{playing ? (
					<span className="shrink-0 text-xs text-muted-foreground">{t("playerEpisodeNow")}</span>
				) : played ? (
					<CheckIcon
						aria-label={t("playerEpisodeWatched")}
						className="size-4 shrink-0 text-muted-foreground"
					/>
				) : null}
			</button>
		</li>
	)
}
