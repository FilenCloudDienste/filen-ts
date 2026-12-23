import { useEffect } from "react"
import { useTranslation } from "react-i18next"
import { ListMusicIcon, PlusIcon } from "lucide-react"
import { usePlaylistsQuery } from "@/features/audio/queries/playlists"
import { isSettledPlaylistEntry } from "@/features/audio/lib/playlists"
import { resolveSelectedPlaylist } from "@/features/audio/lib/playlistSelection"
import { usePlaylistSelection } from "@/features/audio/hooks/usePlaylistSelection"
import { rememberLastOpened } from "@/features/shell/lib/lastOpened"
import { openPlaylistDialog } from "@/features/audio/store/usePlaylistDialogStore"
import { PlaylistPane } from "@/features/audio/components/playlistPane"
import { PlaylistDialogsHost } from "@/features/audio/components/playlistDialogsHost"
import { playlistForKeyTarget, trackUuidOf } from "@/features/audio/lib/playlistKeys.logic"
import { startPlaylist, startShuffledPlaylist } from "@/features/audio/lib/playlistPlayback"
import { ignoredUnderOverlays, OUTSIDE_OVERLAYS, useAction } from "@/lib/keymap/useAction"
import { blockingQueryError } from "@/queries/blockingError"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { useIsOnline } from "@/lib/useIsOnline"
import { Button } from "@/components/ui/button"
import { PendingState } from "@/components/pendingState"
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle, EmptyDescription, EmptyContent } from "@/components/ui/empty"
import type { Options } from "react-hotkeys-hook"

// Rename and delete act on a playlist, so they stand down with focus in a track row: Delete there means the track, never
// the whole playlist (playlistPane.tsx's TRACK_ROW_KEYS is the reverse gate).
const PLAYLIST_WRITE_KEYS: Options = {
	ignoreEventWhen: event => ignoredUnderOverlays(event) || trackUuidOf(event.target) !== null
}

// The main pane of the /playlists split view; the list is the shell's PlaylistsSidebar. `selectedUuid`
// is the route's raw `uuid` path param, resolved here exactly as the sidebar resolves its highlight
// (usePlaylistSelection, then resolveSelectedPlaylist) — both read the one playlists query, so neither
// costs a request. The playlist shown becomes the one a bare /playlists reopens.
export function PlaylistsScreen({ selectedUuid }: { selectedUuid: string | undefined }) {
	const { t } = useTranslation(["audio", "common"])
	const isOnline = useIsOnline()
	const playlistsQuery = usePlaylistsQuery()
	const selection = usePlaylistSelection(selectedUuid)
	const playlist = resolveSelectedPlaylist(playlistsQuery.data ?? [], selection.uuid)
	const shownUuid = selection.deciding ? undefined : playlist?.uuid
	const entries = playlistsQuery.data ?? []
	const shown = selection.deciding ? null : playlist
	const loadError = blockingQueryError(playlistsQuery)
	// Every playlist there is may be degraded: that is a failure to load them, not an empty list.
	const failure = loadError !== null ? errorLabel(loadError) : playlist === null && entries.length > 0 ? t("playlistDegraded") : null

	// Defs in features/audio/lib/playlistKeymap.ts. The page's commands stand down under any dialog or menu, and take the
	// buttons' and the ⋯ menu's gates: a write is off offline (the palette leaves it out too), playing needs a track.
	useAction(
		"playlists.newPlaylist",
		() => {
			openPlaylistDialog({ kind: "create" })
		},
		{ ...OUTSIDE_OVERLAYS, enabled: isOnline },
		[isOnline]
	)

	useAction(
		"playlists.rename",
		event => {
			const target = playlistForKeyTarget(entries, shown, event.target)

			if (target !== null) {
				event.preventDefault()
				openPlaylistDialog({ kind: "rename", playlist: target })
			}
		},
		{ ...PLAYLIST_WRITE_KEYS, enabled: isOnline },
		[isOnline, entries, shown]
	)

	useAction(
		"playlists.delete",
		event => {
			const target = playlistForKeyTarget(entries, shown, event.target)

			if (target !== null) {
				event.preventDefault()
				openPlaylistDialog({ kind: "delete", playlist: target })
			}
		},
		{ ...PLAYLIST_WRITE_KEYS, enabled: isOnline },
		[isOnline, entries, shown]
	)

	useAction(
		"playlists.play",
		event => {
			const target = playlistForKeyTarget(entries, shown, event.target)

			if (target !== null && target.files.length > 0) {
				startPlaylist(target, 0)
			}
		},
		OUTSIDE_OVERLAYS,
		[entries, shown]
	)

	useAction(
		"playlists.shuffle",
		event => {
			const target = playlistForKeyTarget(entries, shown, event.target)

			if (target !== null && target.files.length > 0) {
				startShuffledPlaylist(target)
			}
		},
		OUTSIDE_OVERLAYS,
		[entries, shown]
	)

	useEffect(() => {
		if (shownUuid !== undefined) {
			rememberLastOpened("playlists", shownUuid)
		}
	}, [shownUuid])

	return (
		<>
			{playlistsQuery.status === "pending" || selection.deciding ? (
				<PendingState
					fetchStatus={playlistsQuery.status === "pending" ? playlistsQuery.fetchStatus : "idle"}
					size="lg"
				/>
			) : failure !== null ? (
				<div className="flex flex-col items-center gap-3 px-4 py-10">
					<p className="text-center text-sm text-destructive">{failure}</p>
					{/* No retry mends files that do not parse. */}
					{loadError !== null || !entries.every(isSettledPlaylistEntry) ? (
						<Button
							size="sm"
							variant="outline"
							disabled={playlistsQuery.isFetching}
							onClick={() => {
								void playlistsQuery.refetch()
							}}
						>
							{t("common:tryAgain")}
						</Button>
					) : null}
				</div>
			) : playlist !== null ? (
				<PlaylistPane
					// A different playlist is a different page: drag/remove state never carries across.
					key={playlist.uuid}
					playlist={playlist}
				/>
			) : (
				<Empty className="flex-1 border-none p-10 app-region-chrome">
					<EmptyHeader>
						<EmptyMedia>
							<ListMusicIcon />
						</EmptyMedia>
						<EmptyTitle>{t("playlistsEmptyTitle")}</EmptyTitle>
						<EmptyDescription>{t("playlistsEmptyBody")}</EmptyDescription>
					</EmptyHeader>
					<EmptyContent>
						<Button
							disabled={!isOnline}
							onClick={() => {
								openPlaylistDialog({ kind: "create" })
							}}
						>
							<PlusIcon />
							{t("playlistsEmptyAction")}
						</Button>
					</EmptyContent>
				</Empty>
			)}
			<PlaylistDialogsHost selectedUuid={selectedUuid} />
		</>
	)
}
