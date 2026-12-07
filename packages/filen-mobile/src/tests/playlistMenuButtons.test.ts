import { vi, describe, it, expect, beforeEach } from "vitest"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
import { type TFunction } from "i18next"

// ---------------------------------------------------------------------------
// Mocks — must be declared before any import of the module under test
// ---------------------------------------------------------------------------

vi.mock("expo-router", () => ({
	router: { push: vi.fn(), back: vi.fn(), canGoBack: vi.fn(() => false) }
}))

vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))

vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))

vi.mock("@/lib/prompts", () => ({
	default: { alert: vi.fn(), input: vi.fn() }
}))

vi.mock("@/components/ui/fullScreenLoadingModal", async () => await import("@/tests/mocks/fullScreenLoadingModal"))

// audio singleton — only needs to expose the shapes the builder passes callbacks to
vi.mock("@/features/audio/audio", () => ({
	default: {
		clearQueue: vi.fn(),
		replaceQueue: vi.fn(),
		play: vi.fn().mockResolvedValue(undefined),
		setShuffleEnabled: vi.fn(),
		appendToQueue: vi.fn(async (items: unknown[]) => items.map(() => true)),
		getQueue: vi.fn(() => []),
		renamePlaylist: vi.fn(),
		deletePlaylist: vi.fn(),
		addFilesToPlaylist: vi.fn(),
		addTracksToPlaylist: vi.fn(),
		removeFilesFromPlaylist: vi.fn(),
		savePlaylist: vi.fn()
	}
}))

vi.mock("@/features/drive/driveSelectSession", () => ({
	selectDriveItems: vi.fn()
}))

vi.mock("@/features/audio/playlistsSelect", () => ({
	selectPlaylists: vi.fn()
}))

vi.mock("@/lib/bulkOps", () => ({
	runBulk: vi.fn()
}))

// The store is imported at the module level; provide a minimal stub so the
// module resolves without pulling in zustand internals.
vi.mock("@/features/audio/store/usePlaylistTracks.store", () => ({
	default: {
		getState: vi.fn(() => ({
			clearSelectedTracks: vi.fn(),
			selectAllTracks: vi.fn(),
			selectedTracks: []
		}))
	}
}))

// ---------------------------------------------------------------------------
// Subject under test
// ---------------------------------------------------------------------------

import { buildSelectionMenuButtons, buildPlaylistMenuButtons } from "@/features/audio/components/playlistMenuButtons"
import type { PlaylistWithItems } from "@/features/audio/audio"
import type { PlaylistTrack } from "@/features/audio/store/usePlaylistTracks.store"
import type { MenuButton } from "@/components/ui/menu"
import audio from "@/features/audio/audio"
import { runBulk } from "@/lib/bulkOps"
import { selectPlaylists } from "@/features/audio/playlistsSelect"

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Minimal t() that returns the key — mirrors the pattern used throughout the suite
const t = ((key: string) => key) as unknown as TFunction

function makeTrack(uuid: string): PlaylistTrack {
	return {
		uuid,
		name: `track-${uuid}.mp3`,
		mime: "audio/mpeg",
		size: 1000,
		bucket: "b",
		key: "k",
		version: 1,
		chunks: 1,
		region: "de-1",
		playlist: "playlist-uuid",
		item: {} as PlaylistTrack["item"]
	}
}

function makePlaylist(files: PlaylistTrack[] = []): PlaylistWithItems {
	return {
		uuid: "playlist-uuid",
		name: "My Playlist",
		created: 1000,
		updated: 2000,
		files
	}
}

// ---------------------------------------------------------------------------
// #64 — buildSelectionMenuButtons
// ---------------------------------------------------------------------------

describe("buildSelectionMenuButtons", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("always returns exactly 4 buttons", () => {
		const playlist = makePlaylist([makeTrack("a"), makeTrack("b")])
		const selectedTracks = [makeTrack("a")]
		const buttons = buildSelectionMenuButtons({ t, playlist, selectedTracks })

		expect(buttons).toHaveLength(4)
	})

	it("returns buttons with the correct ids in order", () => {
		const playlist = makePlaylist([makeTrack("a")])
		const selectedTracks: PlaylistTrack[] = []
		const buttons = buildSelectionMenuButtons({ t, playlist, selectedTracks })
		const ids = buttons.map((b: MenuButton) => b.id)

		expect(ids).toEqual(["selectAllTracks", "bulkAddToQueue", "bulkAddToPlaylist", "bulkRemoveTracks"])
	})

	it("selectAllTracks title is 'deselect_all' when all tracks are selected", () => {
		const tracks = [makeTrack("a"), makeTrack("b")]
		const playlist = makePlaylist(tracks)
		const buttons = buildSelectionMenuButtons({ t, playlist, selectedTracks: tracks })
		const selectAllBtn = buttons.find((b: MenuButton) => b.id === "selectAllTracks")

		expect(selectAllBtn?.title).toBe("deselect_all")
	})

	it("selectAllTracks title is 'select_all' when fewer than all tracks are selected", () => {
		const tracks = [makeTrack("a"), makeTrack("b"), makeTrack("c")]
		const playlist = makePlaylist(tracks)
		const selectedTracks = [makeTrack("a")]
		const buttons = buildSelectionMenuButtons({ t, playlist, selectedTracks })
		const selectAllBtn = buttons.find((b: MenuButton) => b.id === "selectAllTracks")

		expect(selectAllBtn?.title).toBe("select_all")
	})

	it("selectAllTracks title is 'select_all' when nothing is selected", () => {
		const tracks = [makeTrack("a"), makeTrack("b")]
		const playlist = makePlaylist(tracks)
		const buttons = buildSelectionMenuButtons({ t, playlist, selectedTracks: [] })
		const selectAllBtn = buttons.find((b: MenuButton) => b.id === "selectAllTracks")

		expect(selectAllBtn?.title).toBe("select_all")
	})

	it("bulkRemoveTracks has destructive:true", () => {
		const playlist = makePlaylist([makeTrack("a")])
		const buttons = buildSelectionMenuButtons({ t, playlist, selectedTracks: [] })
		const bulkRemoveBtn = buttons.find((b: MenuButton) => b.id === "bulkRemoveTracks")

		expect(bulkRemoveBtn?.destructive).toBe(true)
	})

	it("bulkRemoveTracks has requiresOnline:true", () => {
		const playlist = makePlaylist([makeTrack("a")])
		const buttons = buildSelectionMenuButtons({ t, playlist, selectedTracks: [] })
		const bulkRemoveBtn = buttons.find((b: MenuButton) => b.id === "bulkRemoveTracks")

		expect(bulkRemoveBtn?.requiresOnline).toBe(true)
	})

	it("bulkAddToPlaylist has requiresOnline:true", () => {
		const playlist = makePlaylist([makeTrack("a")])
		const buttons = buildSelectionMenuButtons({ t, playlist, selectedTracks: [] })
		const bulkAddBtn = buttons.find((b: MenuButton) => b.id === "bulkAddToPlaylist")

		expect(bulkAddBtn?.requiresOnline).toBe(true)
	})

	it("selectAllTracks title toggles correctly on the boundary (one track selected out of one)", () => {
		// exactly 1 selected, playlist has exactly 1 track → deselect_all
		const track = makeTrack("x")
		const playlist = makePlaylist([track])
		const buttons = buildSelectionMenuButtons({ t, playlist, selectedTracks: [track] })
		const selectAllBtn = buttons.find((b: MenuButton) => b.id === "selectAllTracks")

		expect(selectAllBtn?.title).toBe("deselect_all")
	})
})

// ---------------------------------------------------------------------------
// #51 — bulkAddToQueue auto-starts playback on empty queue
// ---------------------------------------------------------------------------

describe("buildSelectionMenuButtons — bulkAddToQueue #51", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("calls audio.play() after runBulk when queue was empty and tracks were added", async () => {
		// Simulate: queue empty before bulk-add, non-empty after
		const getQueueMock = vi.mocked(audio.getQueue)

		getQueueMock
			.mockReturnValueOnce([]) // before runBulk (queueWasEmpty check)
			.mockReturnValueOnce([{ playlistUuid: "p", item: {} as PlaylistTrack["item"] }]) // after runBulk (non-empty check)

		// runBulk is a no-op mock; the handler relies on getQueue() state changes
		vi.mocked(runBulk).mockResolvedValue(true)

		const playlist = makePlaylist([makeTrack("a")])
		const selectedTracks = [makeTrack("a")]
		const buttons = buildSelectionMenuButtons({ t, playlist, selectedTracks })
		const bulkAddBtn = buttons.find((b: MenuButton) => b.id === "bulkAddToQueue")

		await bulkAddBtn?.onPress?.()

		expect(audio.play).toHaveBeenCalledOnce()
	})

	it("does NOT call audio.play() when queue was already non-empty before bulk-add", async () => {
		const getQueueMock = vi.mocked(audio.getQueue)

		getQueueMock.mockReturnValue([{ playlistUuid: "p", item: {} as PlaylistTrack["item"] }])

		vi.mocked(runBulk).mockResolvedValue(true)

		const playlist = makePlaylist([makeTrack("a")])
		const selectedTracks = [makeTrack("a")]
		const buttons = buildSelectionMenuButtons({ t, playlist, selectedTracks })
		const bulkAddBtn = buttons.find((b: MenuButton) => b.id === "bulkAddToQueue")

		await bulkAddBtn?.onPress?.()

		expect(audio.play).not.toHaveBeenCalled()
	})

	it("does NOT call audio.play() when queue is still empty after bulk-add (all tracks undecryptable)", async () => {
		const getQueueMock = vi.mocked(audio.getQueue)

		getQueueMock.mockReturnValue([]) // empty both before and after

		vi.mocked(runBulk).mockResolvedValue(true)

		const playlist = makePlaylist([makeTrack("a")])
		const selectedTracks = [makeTrack("a")]
		const buttons = buildSelectionMenuButtons({ t, playlist, selectedTracks })
		const bulkAddBtn = buttons.find((b: MenuButton) => b.id === "bulkAddToQueue")

		await bulkAddBtn?.onPress?.()

		expect(audio.play).not.toHaveBeenCalled()
	})
})

describe("buildSelectionMenuButtons — bulkAddToQueue batching", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("hands runBulk the whole selection as one item and appends it in a single call", async () => {
		vi.mocked(runBulk).mockResolvedValue(true)

		const playlist = makePlaylist([makeTrack("a"), makeTrack("b")])
		const selectedTracks = [makeTrack("a"), makeTrack("b")]
		const buttons = buildSelectionMenuButtons({ t, playlist, selectedTracks })

		await buttons.find((b: MenuButton) => b.id === "bulkAddToQueue")?.onPress?.()

		const runBulkArg = vi.mocked(runBulk).mock.calls[0]?.[0] as unknown as {
			items: PlaylistTrack[][]
			op: (tracks: PlaylistTrack[]) => Promise<void>
		}

		expect(runBulkArg.items).toEqual([selectedTracks])

		await runBulkArg.op(selectedTracks)

		expect(audio.appendToQueue).toHaveBeenCalledOnce()
		expect(audio.appendToQueue).toHaveBeenCalledWith(
			selectedTracks.map(track => ({
				playlistUuid: playlist.uuid,
				item: track.item
			}))
		)
	})

	it("passes no items to runBulk for an empty selection", async () => {
		vi.mocked(runBulk).mockResolvedValue(false)

		const buttons = buildSelectionMenuButtons({ t, playlist: makePlaylist([makeTrack("a")]), selectedTracks: [] })

		await buttons.find((b: MenuButton) => b.id === "bulkAddToQueue")?.onPress?.()

		expect(vi.mocked(runBulk).mock.calls[0]?.[0]?.items).toEqual([])
	})

	it("shows the cannot-decrypt toast when any track was dropped", async () => {
		const { default: alerts } = await import("@/lib/alerts")

		vi.mocked(audio.appendToQueue).mockResolvedValueOnce([true, false])
		vi.mocked(runBulk).mockImplementationOnce(async ({ items, op }) => {
			await Promise.all(items.map(item => op(item)))

			return true
		})

		const selectedTracks = [makeTrack("a"), makeTrack("b")]
		const buttons = buildSelectionMenuButtons({ t, playlist: makePlaylist(selectedTracks), selectedTracks })

		await buttons.find((b: MenuButton) => b.id === "bulkAddToQueue")?.onPress?.()

		expect(alerts.normal).toHaveBeenCalledWith("cannot_decrypt_toast")
	})
})

describe("buildSelectionMenuButtons — bulkAddToPlaylist selection snapshot (AU-13)", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("appends the build-time selection even after navigation clears the track store", async () => {
		const track = makeTrack("t1")
		const playlist = makePlaylist()
		const target: PlaylistWithItems = { uuid: "target-uuid", name: "Target", created: 1, updated: 2, files: [] }

		// The picker returns the target. In production, pushing /selectPlaylists blurs the source
		// screen, whose useFocusEffect clears selectedTracks — the store stub already returns [] here,
		// reproducing that cleared state. The op must use the build-time `selectedTracks` snapshot, not
		// a post-navigation store re-read (AU-13).
		vi.mocked(selectPlaylists).mockResolvedValue({ cancelled: false, selectedPlaylists: [target] } as never)

		const buttons = buildSelectionMenuButtons({ t, playlist, selectedTracks: [track] })
		const bulkAdd = buttons.find((b: MenuButton) => b.id === "bulkAddToPlaylist")

		await bulkAdd?.onPress?.()

		// runBulk is a no-op mock — grab the op it was handed and run it against the target.
		const runBulkArg = vi.mocked(runBulk).mock.calls[0]?.[0] as unknown as {
			op: (target: PlaylistWithItems) => Promise<void>
		}

		await runBulkArg.op(target)

		expect(audio.addTracksToPlaylist).toHaveBeenCalledTimes(1)

		const addArg = vi.mocked(audio.addTracksToPlaylist).mock.calls[0]?.[0]

		expect(addArg?.tracks.map(track => track.uuid)).toContain("t1")
	})
})

// ---------------------------------------------------------------------------
// #65 — buildPlaylistMenuButtons
// ---------------------------------------------------------------------------

describe("buildPlaylistMenuButtons", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	// --- #21: requiresOnline flags ---
	it("rename button has requiresOnline:true", () => {
		const playlist = makePlaylist([])
		const buttons = buildPlaylistMenuButtons({ t, playlist })
		const btn = buttons.find((b: MenuButton) => b.id === "rename")

		expect(btn?.requiresOnline).toBe(true)
	})

	it("add button has requiresOnline:true", () => {
		const playlist = makePlaylist([])
		const buttons = buildPlaylistMenuButtons({ t, playlist })
		const btn = buttons.find((b: MenuButton) => b.id === "add")

		expect(btn?.requiresOnline).toBe(true)
	})

	it("delete button has requiresOnline:true", () => {
		const playlist = makePlaylist([])
		const buttons = buildPlaylistMenuButtons({ t, playlist })
		const btn = buttons.find((b: MenuButton) => b.id === "delete")

		expect(btn?.requiresOnline).toBe(true)
	})

	it("requiresOnline is present on all three mutating buttons when playlist has files", () => {
		const playlist = makePlaylist([makeTrack("a")])
		const buttons = buildPlaylistMenuButtons({ t, playlist })
		const ids = ["rename", "add", "delete"]

		for (const id of ids) {
			const btn = buttons.find((b: MenuButton) => b.id === id)

			expect(btn?.requiresOnline, `${id} should have requiresOnline:true`).toBe(true)
		}
	})

	it("returns 3 buttons when playlist has no files", () => {
		const playlist = makePlaylist([])
		const buttons = buildPlaylistMenuButtons({ t, playlist })

		expect(buttons).toHaveLength(3)
	})

	it("returns 6 buttons when playlist has files", () => {
		const playlist = makePlaylist([makeTrack("a"), makeTrack("b")])
		const buttons = buildPlaylistMenuButtons({ t, playlist })

		expect(buttons).toHaveLength(6)
	})

	it("first button is 'play' when playlist has files", () => {
		const playlist = makePlaylist([makeTrack("a")])
		const buttons = buildPlaylistMenuButtons({ t, playlist })

		expect(buttons[0]?.id).toBe("play")
	})

	it("second button is 'shufflePlay' when playlist has files", () => {
		const playlist = makePlaylist([makeTrack("a")])
		const buttons = buildPlaylistMenuButtons({ t, playlist })

		expect(buttons[1]?.id).toBe("shufflePlay")
	})

	it("play disables shuffle and starts in-order at position 0", async () => {
		vi.mocked(audio.replaceQueue).mockResolvedValue({ droppedUndecryptable: false })

		const playlist = makePlaylist([makeTrack("a"), makeTrack("b"), makeTrack("c")])
		const buttons = buildPlaylistMenuButtons({ t, playlist })
		const playBtn = buttons.find((b: MenuButton) => b.id === "play")

		await playBtn?.onPress?.()

		expect(audio.setShuffleEnabled).toHaveBeenCalledWith(false)
		expect(audio.replaceQueue).toHaveBeenCalledWith(expect.objectContaining({ startingPosition: 0 }))
		// replaceQueue supersedes on its own; a stop would drop the lock screen and the first track's download.
		expect(audio.clearQueue).not.toHaveBeenCalled()
	})

	it("shufflePlay enables shuffle and starts on a random in-range track", async () => {
		vi.mocked(audio.replaceQueue).mockResolvedValue({ droppedUndecryptable: false })

		const playlist = makePlaylist([makeTrack("a"), makeTrack("b"), makeTrack("c")])
		const buttons = buildPlaylistMenuButtons({ t, playlist })
		const shuffleBtn = buttons.find((b: MenuButton) => b.id === "shufflePlay")

		await shuffleBtn?.onPress?.()

		expect(audio.setShuffleEnabled).toHaveBeenCalledWith(true)

		const startingPosition = vi.mocked(audio.replaceQueue).mock.calls[0]?.[0]?.startingPosition ?? -1

		expect(startingPosition).toBeGreaterThanOrEqual(0)
		expect(startingPosition).toBeLessThan(playlist.files.length)
	})

	it("button ids without files are ['rename', 'add', 'delete']", () => {
		const playlist = makePlaylist([])
		const buttons = buildPlaylistMenuButtons({ t, playlist })
		const ids = buttons.map((b: MenuButton) => b.id)

		expect(ids).toEqual(["rename", "add", "delete"])
	})

	it("button ids with files are ['play', 'shufflePlay', 'addToQueue', 'rename', 'add', 'delete']", () => {
		const playlist = makePlaylist([makeTrack("a")])
		const buttons = buildPlaylistMenuButtons({ t, playlist })
		const ids = buttons.map((b: MenuButton) => b.id)

		expect(ids).toEqual(["play", "shufflePlay", "addToQueue", "rename", "add", "delete"])
	})

	it("delete button has destructive:true", () => {
		const playlist = makePlaylist([])
		const buttons = buildPlaylistMenuButtons({ t, playlist })
		const deleteBtn = buttons.find((b: MenuButton) => b.id === "delete")

		expect(deleteBtn?.destructive).toBe(true)
	})

	it("rename button id is 'rename'", () => {
		const playlist = makePlaylist([])
		const buttons = buildPlaylistMenuButtons({ t, playlist })

		expect(buttons.some((b: MenuButton) => b.id === "rename")).toBe(true)
	})

	it("add button id is 'add'", () => {
		const playlist = makePlaylist([])
		const buttons = buildPlaylistMenuButtons({ t, playlist })

		expect(buttons.some((b: MenuButton) => b.id === "add")).toBe(true)
	})

	it("play button is absent when playlist has no files", () => {
		const playlist = makePlaylist([])
		const buttons = buildPlaylistMenuButtons({ t, playlist })

		expect(buttons.some((b: MenuButton) => b.id === "play")).toBe(false)
	})

	it("addToQueue button is absent when playlist has no files", () => {
		const playlist = makePlaylist([])
		const buttons = buildPlaylistMenuButtons({ t, playlist })

		expect(buttons.some((b: MenuButton) => b.id === "addToQueue")).toBe(false)
	})

	it("addToQueue appends every playlist file in one call and toasts dropped tracks", async () => {
		const { default: alerts } = await import("@/lib/alerts")
		const playlist = makePlaylist([makeTrack("a"), makeTrack("b")])

		vi.mocked(audio.appendToQueue).mockResolvedValueOnce([true, false])
		vi.mocked(audio.getQueue).mockReturnValueOnce([])

		const buttons = buildPlaylistMenuButtons({ t, playlist })

		await buttons.find((b: MenuButton) => b.id === "addToQueue")?.onPress?.()

		expect(audio.appendToQueue).toHaveBeenCalledOnce()
		expect(audio.appendToQueue).toHaveBeenCalledWith(
			playlist.files.map(file => ({
				playlistUuid: playlist.uuid,
				item: file.item
			}))
		)
		expect(alerts.normal).toHaveBeenCalledWith("cannot_decrypt_toast")
		// Queue was empty before the add.
		expect(audio.play).toHaveBeenCalledOnce()
	})

	it("single-file playlist still yields 6 buttons", () => {
		const playlist = makePlaylist([makeTrack("only")])
		const buttons = buildPlaylistMenuButtons({ t, playlist })

		expect(buttons).toHaveLength(6)
	})
})
