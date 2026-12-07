import { router } from "@/lib/router"
import { run } from "@filen/shared"
import alerts from "@/lib/alerts"
import audio, { type PlaylistWithItems } from "@/features/audio/audio"
import { confirmPrompt, inputPrompt } from "@/lib/promptFlow"
import { runWithLoading } from "@/components/ui/fullScreenLoadingModal"
import { selectDriveItems } from "@/features/drive/driveSelectSession"
import { selectPlaylists } from "@/features/audio/playlistsSelect"
import usePlaylistTracksStore, { type PlaylistTrack } from "@/features/audio/store/usePlaylistTracks.store"
import { runBulk } from "@/lib/bulkOps"
import type { MenuButton } from "@/components/ui/menu"
import { selectAllMenuButton } from "@/components/ui/selectAllMenuButton"
import { type TFunction } from "i18next"
import logger from "@/lib/logger"

/**
 * Shared "add tracks to playlist" flow: opens the drive item picker filtered to audio files,
 * pre-excluding the playlist's current items from the selectable set, then persists the additions.
 * Actual deduplication against existing playlist items is handled inside `audio.addFilesToPlaylist`.
 * Called from both the playlist header menu and the empty-state CTA.
 */
export async function addTracksToPlaylistFlow({ playlist }: { playlist: PlaylistWithItems }): Promise<void> {
	const selectDriveItemsResult = await run(async () => {
		return await selectDriveItems({
			type: "multiple",
			files: true,
			directories: false,
			items: playlist.files.map(file => file.item),
			previewType: "audio"
		})
	})

	if (!selectDriveItemsResult.success) {
		logger.error("audio", "drive item selection failed in add-tracks flow", { playlistUuid: playlist.uuid, error: selectDriveItemsResult.error })
		alerts.error(selectDriveItemsResult.error)

		return
	}

	if (selectDriveItemsResult.data.cancelled) {
		return
	}

	const items = selectDriveItemsResult.data.selectedItems

	const result = await runWithLoading(async () => {
		await audio.addFilesToPlaylist({
			playlist,
			items
		})
	})

	if (!result.success) {
		logger.error("audio", "addFilesToPlaylist failed", { playlistUuid: playlist.uuid, error: result.error })
		alerts.error(result.error)
	}
}

/**
 * Right-menu buttons shown while tracks are selected (bulk actions).
 */
export function buildSelectionMenuButtons({
	t,
	playlist,
	selectedTracks,
	visibleTracks
}: {
	t: TFunction
	playlist: PlaylistWithItems
	selectedTracks: PlaylistTrack[]
	visibleTracks?: PlaylistTrack[]
}): MenuButton[] {
	const buttons: MenuButton[] = []

	// Select-all operates on the currently visible (search-filtered) set, falling back to
	// the full playlist when no filter is applied — so "Select all" never reaches hidden tracks.
	const selectableTracks = visibleTracks ?? playlist.files
	// Indexed rather than a nested scan — this was O(visible x selected), and it re-runs on every
	// selection toggle. `Set.has` is SameValueZero, identical to `===` for the string uuids, and
	// `every` still visits the same elements in the same order and short-circuits at the same index.
	const selectedTrackUuids = new Set(selectedTracks.map(st => st.uuid))
	const allVisibleSelected = selectableTracks.length > 0 && selectableTracks.every(track => selectedTrackUuids.has(track.uuid))

	buttons.push(
		selectAllMenuButton({
			t,
			id: "selectAllTracks",
			allSelected: allVisibleSelected,
			onClear: () => usePlaylistTracksStore.getState().clearSelectedTracks(),
			// An empty filtered set would replace the selection with [].
			onSelectAll: () => {
				if (selectableTracks.length === 0) {
					return
				}

				usePlaylistTracksStore.getState().selectAllTracks(selectableTracks)
			}
		})
	)

	buttons.push({
		id: "bulkAddToQueue",
		title: t("add_to_queue"),
		icon: "queue",
		onPress: async () => {
			const playlistUuid = playlist.uuid
			const queueWasEmpty = audio.getQueue().length === 0

			let droppedUndecryptable = false

			// One batch op: a single queue append instead of one per track.
			await runBulk({
				items: selectedTracks.length > 0 ? [selectedTracks] : [],
				clearSelection: () => usePlaylistTracksStore.getState().clearSelectedTracks(),
				op: async tracks => {
					const addedResults = await audio.appendToQueue(
						tracks.map(track => ({
							playlistUuid,
							item: track.item
						}))
					)

					if (addedResults.some(added => !added)) {
						droppedUndecryptable = true
					}
				}
			})

			if (droppedUndecryptable) {
				alerts.normal(t("cannot_decrypt_toast"))
			}

			if (queueWasEmpty && audio.getQueue().length > 0) {
				startPlayback()
			}
		}
	})

	// Add to another playlist (the picker excludes the current playlist).
	// For each target playlist, append all selected tracks (deduped by uuid)
	// and save once per target — that's the per-item op of runBulk, where
	// "item" is the target playlist, not the source track.
	buttons.push({
		id: "bulkAddToPlaylist",
		title: t("add_to_playlist"),
		icon: "plus",
		requiresOnline: true,
		onPress: async () => {
			const selectResult = await run(async () => {
				return await selectPlaylists({
					playlistUuidsToExclude: [playlist.uuid]
				})
			})

			if (!selectResult.success) {
				logger.error("audio", "select playlists failed in bulk-add flow", { playlistUuid: playlist.uuid, error: selectResult.error })
				alerts.error(selectResult.error)

				return
			}

			if (selectResult.data.cancelled || selectResult.data.selectedPlaylists.length === 0) {
				return
			}

			const targets = selectResult.data.selectedPlaylists

			await runBulk({
				items: targets,
				clearSelection: () => usePlaylistTracksStore.getState().clearSelectedTracks(),
				op: async target => {
					// Use the build-time selection snapshot (the selectedTracks closure), NOT a live
					// store re-read: opening the picker pushes /selectPlaylists, which blurs this screen,
					// whose useFocusEffect clears selectedTracks — so a post-navigation getState() read is
					// empty and nothing would be appended (AU-13). bulkAddToQueue already uses the closure.
					// addTracksToPlaylist dedups against the FRESHEST copy and re-stamps the target uuid.
					await audio.addTracksToPlaylist({
						playlist: target,
						tracks: selectedTracks
					})
				}
			})
		}
	})

	buttons.push({
		id: "bulkRemoveTracks",
		title: t("remove_from_playlist"),
		icon: "delete",
		destructive: true,
		requiresOnline: true,
		onPress: async () => {
			const currentPlaylist = playlist

			await runBulk({
				items: [currentPlaylist],
				clearSelection: () => usePlaylistTracksStore.getState().clearSelectedTracks(),
				confirm: {
					title: t("remove_from_playlist"),
					message: t("are_you_sure_remove_selected_from_playlist"),
					okText: t("remove"),
					cancelText: t("cancel"),
					destructive: true
				},
				op: async p => {
					// Re-read selection from the live store rather than the
					// render-time closure — between menu open and confirm,
					// the user can still toggle tracks.
					const liveSelectedUuids = usePlaylistTracksStore.getState().selectedTracks.map(t => t.uuid)

					await audio.removeFilesFromPlaylist({
						playlist: p,
						uuids: liveSelectedUuids
					})
				}
			})
		}
	})

	return buttons
}

/**
 * Starts loading the current queue position without awaiting the download, so nothing blocks: the
 * player shows the loading state and its controls stay usable. A failed load is reported here.
 */
export function startPlayback(): void {
	audio.play().catch(e => {
		logger.error("audio", "playback failed to start", { error: e })
		alerts.error(e)
	})
}

/**
 * Replaces the queue with the playlist starting at `startingPosition` and starts playback without
 * awaiting the track's download. Callers own any shuffle/queue preamble.
 */
export async function replaceQueueAndPlay({
	t,
	playlist,
	startingPosition
}: {
	t: TFunction
	playlist: PlaylistWithItems
	startingPosition: number
}): Promise<void> {
	const { droppedUndecryptable } = await audio.replaceQueue({
		items: playlist.files.map(file => ({
			item: file.item,
			playlistUuid: playlist.uuid
		})),
		startingPosition
	})

	if (droppedUndecryptable) {
		alerts.normal(t("cannot_decrypt_toast"))
	}

	startPlayback()
}

/**
 * Play / shuffle play / add to queue. Empty when the playlist has no tracks.
 */
export function playlistPlaybackButtons({ t, playlist }: { t: TFunction; playlist: PlaylistWithItems }): MenuButton[] {
	if (playlist.files.length === 0) {
		return []
	}

	return [
		{
			id: "play",
			title: t("play"),
			icon: "play",
			onPress: async () => {
				// Local queue work only; the download runs behind the player's loading state.
				const result = await run(async () => {
					// Plain play is deterministically in-order: clear any inherited shuffle
					// mode so a previous "Shuffle play" doesn't bleed into this playback.
					// No clearQueue(): replaceQueue already supersedes the old queue, and stopping would drop the
					// lock screen and restart a download of the same first track.
					await audio.setShuffleEnabled(false)
					await replaceQueueAndPlay({
						t,
						playlist,
						startingPosition: 0
					})
				})

				if (!result.success) {
					logger.error("audio", "play playlist failed", { playlistUuid: playlist.uuid, error: result.error })
					alerts.error(result.error)
				}
			}
		},
		{
			id: "shufflePlay",
			title: t("shuffle_play"),
			icon: "listBullet",
			onPress: async () => {
				const result = await run(async () => {
					await audio.setShuffleEnabled(true)

					// Start on a random track so "Shuffle play" actually begins shuffled —
					// replaceQueue pins startingPosition first in the shuffle order and play()
					// loads it; with position 0 the first track would always be track #1.
					await replaceQueueAndPlay({
						t,
						playlist,
						startingPosition: Math.floor(Math.random() * playlist.files.length)
					})
				})

				if (!result.success) {
					logger.error("audio", "shuffle play playlist failed", { playlistUuid: playlist.uuid, error: result.error })
					alerts.error(result.error)
				}
			}
		},
		{
			id: "addToQueue",
			title: t("add_to_queue"),
			icon: "queue",
			onPress: async () => {
				const result = await run(async () => {
					const queueLengthBefore = audio.getQueue().length

					const addedResults = await audio.appendToQueue(
						playlist.files.map(file => ({
							playlistUuid: playlist.uuid,
							item: file.item
						}))
					)

					if (addedResults.some(added => !added)) {
						alerts.normal(t("cannot_decrypt_toast"))
					}

					if (queueLengthBefore === 0) {
						startPlayback()
					}
				})

				if (!result.success) {
					logger.error("audio", "add playlist to queue failed", { playlistUuid: playlist.uuid, error: result.error })
					alerts.error(result.error)
				}
			}
		}
	]
}

export function renamePlaylistButton({ t, playlist, title }: { t: TFunction; playlist: PlaylistWithItems; title: string }): MenuButton {
	return {
		id: "rename",
		icon: "edit",
		title,
		requiresOnline: true,
		onPress: async () => {
			const newName = await inputPrompt(
				{
					title: t("rename_playlist"),
					message: t("enter_playlist_name"),
					cancelText: t("cancel"),
					okText: t("rename"),
					defaultValue: playlist.name
				},
				{ tag: "audio", message: "rename playlist prompt failed", level: "error", context: { playlistUuid: playlist.uuid } },
				{ trim: true }
			)

			if (newName === null) {
				return
			}

			const result = await runWithLoading(async () => {
				await audio.renamePlaylist({
					playlist,
					name: newName
				})
			})

			if (!result.success) {
				logger.error("audio", "rename playlist failed", { playlistUuid: playlist.uuid, error: result.error })
				alerts.error(result.error)
			}
		}
	}
}

export function addTracksButton({ t, playlist, id }: { t: TFunction; playlist: PlaylistWithItems; id: string }): MenuButton {
	return {
		id,
		icon: "plus",
		title: t("add_tracks"),
		requiresOnline: true,
		onPress: async () => {
			await addTracksToPlaylistFlow({ playlist })
		}
	}
}

export function deletePlaylistButton({
	t,
	playlist,
	title,
	afterDelete
}: {
	t: TFunction
	playlist: PlaylistWithItems
	title: string
	afterDelete?: () => void
}): MenuButton {
	return {
		id: "delete",
		icon: "delete",
		title,
		destructive: true,
		requiresOnline: true,
		onPress: async () => {
			const confirmed = await confirmPrompt(
				{
					title: t("delete_playlist"),
					message: t("delete_playlist_confirm"),
					cancelText: t("cancel"),
					okText: t("delete"),
					destructive: true
				},
				{ tag: "audio", message: "delete playlist prompt failed", level: "error", context: { playlistUuid: playlist.uuid } }
			)

			if (!confirmed) {
				return
			}

			const result = await runWithLoading(async () => {
				await audio.deletePlaylist({
					playlist
				})
			})

			if (!result.success) {
				logger.error("audio", "delete playlist failed", { playlistUuid: playlist.uuid, error: result.error })
				alerts.error(result.error)

				return
			}

			afterDelete?.()
		}
	}
}

/**
 * Right-menu buttons shown in normal mode (play / add to queue / rename / add tracks / delete).
 */
export function buildPlaylistMenuButtons({ t, playlist }: { t: TFunction; playlist: PlaylistWithItems }): MenuButton[] {
	return [
		...playlistPlaybackButtons({ t, playlist }),
		renamePlaylistButton({ t, playlist, title: t("rename_playlist") }),
		addTracksButton({ t, playlist, id: "add" }),
		deletePlaylistButton({ t, playlist, title: t("delete_playlist"), afterDelete: () => router.back() })
	]
}
