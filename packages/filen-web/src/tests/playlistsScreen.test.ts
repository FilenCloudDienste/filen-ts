// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mockViewportHeight } from "@/tests/support/viewport"
import { render, screen, cleanup, within, waitFor, fireEvent, act } from "@testing-library/react"
import { createElement, type ReactNode } from "react"
import "@/lib/i18n"
import type { PlaylistEntry } from "@/features/audio/queries/playlists"
import type { Playlist, PlaylistFile } from "@filen/shared"
import type { ExternalToast } from "sonner"
import { TRACK_DRAG_TYPE } from "@/features/audio/lib/trackDnd"
import { plainErrorDTO } from "@/lib/sdk/errors"

const { toast } = vi.hoisted(() => ({
	toast: Object.assign(
		vi.fn<(title: string, options?: ExternalToast) => string>(() => "id"),
		{
			success: vi.fn<(title: string, options?: ExternalToast) => string>(),
			error: vi.fn<(title: string, options?: ExternalToast) => string>(),
			dismiss: vi.fn()
		}
	)
}))

vi.mock("sonner", () => ({ toast }))

// Mock boundary: usePlaylistsQuery normally goes through react-query + the real sdk client (a Vite
// `?worker`, unresolvable under this node/jsdom vitest run) — same rationale as playlists.test.ts's own
// mock, but at the hook boundary rather than the sdk client, since this test renders the CONSUMER
// components, not the data layer itself.
const { usePlaylistsQuery } = vi.hoisted(() => ({ usePlaylistsQuery: vi.fn() }))

vi.mock("@/features/audio/queries/playlists", () => ({ usePlaylistsQuery }))

// The pane's AddPlaylistTracksDialog import pulls in drive queries that reach the same real sdk client
// transitively — same mock boundary as transfersScreen.test.ts's own.
// A row with no known tags asks for a read; left unanswered here, so it stays pending.
vi.mock("@/lib/sdk/client", () => ({ sdkApi: { readAudioMetadata: () => new Promise(() => undefined), cancelPreviewDownload: vi.fn() } }))

// The dialog host's create/rename/delete and the pane's remove/reorder transitively reach the same sdk
// client — side-effect-free stubs; the flows themselves are playlists.test.ts's job.
vi.mock("@/features/audio/lib/playlists", () => ({
	playlistFileTrack: (entry: PlaylistFile) => ({ uuid: entry.uuid, name: entry.name, mime: entry.mime, contentType: null, file: {} }),
	createPlaylist: vi.fn(),
	deletePlaylistAction: vi.fn(),
	renamePlaylistAction: vi.fn(),
	removeTracksFromPlaylistAction: vi.fn(),
	reorderPlaylistFileAction: vi.fn(),
	movePlaylistTrackAction: vi.fn()
}))

// startPlaylist/startShuffledPlaylist import the real audioEngine singleton (real DOM/media-session
// wiring) transitively — mocked at this boundary like nowPlayingPanel.test.ts's own audioEngine mock.
vi.mock("@/features/audio/lib/playlistPlayback", () => ({
	startPlaylist: vi.fn(),
	startShuffledPlaylist: vi.fn()
}))

// Play next / Add to queue reach the real audioEngine singleton the same way.
const { queueTracks, queuePlaylist } = vi.hoisted(() => ({ queueTracks: vi.fn(), queuePlaylist: vi.fn() }))

vi.mock("@/features/audio/lib/queueActions", () => ({ queueTracks, queuePlaylist }))

// The remembered playlist, controlled per test: null is "nothing remembered", undefined "still reading".
const { lastOpened } = vi.hoisted(() => ({
	lastOpened: { stored: null as string | null | undefined, remember: vi.fn<(module: string, uuid: string) => void>() }
}))

// The sidebar's resizable panel only reads `data` and calls `refetch()` after a drag.
vi.mock("@/features/shell/queries/sidebarWidth", () => ({
	useSidebarWidthQuery: () => ({ data: 300, refetch: () => Promise.resolve() })
}))

vi.mock("@/features/shell/lib/lastOpened", () => ({
	useLastOpened: () => lastOpened.stored,
	rememberLastOpened: lastOpened.remember
}))

// Persisted track tags are read from kv through the storage leader; a map stands in for it.
const { fakeKv } = vi.hoisted(() => ({ fakeKv: new Map<string, string>() }))

vi.mock("@/lib/storage/leader", () => ({
	acquireStorage: () =>
		Promise.resolve({
			role: "leader" as const,
			api: {
				kvGet: (key: string) => Promise.resolve(fakeKv.get(key) ?? null),
				kvSet: (key: string, value: string) => {
					fakeKv.set(key, value)

					return Promise.resolve()
				},
				kvDelete: (key: string) => {
					fakeKv.delete(key)

					return Promise.resolve()
				},
				kvEntries: (prefix: string) => Promise.resolve([...fakeKv.entries()].filter(([key]) => key.startsWith(prefix)))
			}
		})
}))

// Cover thumbnails are read from the OPFS thumbnail cache; only f1 has one.
vi.mock("@/features/drive/lib/thumbCache", () => ({
	readThumbnailBlob: (uuid: string) => Promise.resolve(uuid === "f1" ? new Blob(["cover"], { type: "image/webp" }) : null),
	deleteThumbnail: vi.fn()
}))

// Router boundary, same shape as notesSidebarRows.test.ts's: Link renders a plain anchor with its params
// filled in, and the sidebar's loose useParams reads `router.uuidParam`.
const router = vi.hoisted(() => ({ uuidParam: undefined as string | undefined }))

vi.mock("@tanstack/react-router", () => ({
	Link: ({ to, params, children, ...rest }: { to: string; params?: { uuid?: string }; children?: ReactNode }) =>
		createElement("a", { ...rest, href: params?.uuid === undefined ? to : to.replace("$uuid", params.uuid) }, children),
	useNavigate: () => () => undefined,
	useParams: ({ select }: { select: (params: { uuid?: string }) => unknown }) =>
		router.uuidParam === undefined ? undefined : select({ uuid: router.uuidParam })
}))

const { PlaylistsScreen } = await import("@/features/audio/screens/playlists")
const { PlaylistsSidebar } = await import("@/features/audio/components/playlistsSidebar")
const { useAudioStore } = await import("@/features/audio/store/useAudioStore")
const { resetTrackTags } = await import("@/features/audio/store/useTrackTagsStore")
const { stringifyEnvelope } = await import("@filen/shared/session")
const { trackTagsKey } = await import("@/features/audio/lib/trackTags.logic")
const { movePlaylistTrackAction, removeTracksFromPlaylistAction, reorderPlaylistFileAction } =
	await import("@/features/audio/lib/playlists")
const { registerAllActions } = await import("@/lib/keymap/actions")
const { liveActionIds } = await import("@/lib/keymap/liveActions")
const { onlineManager } = await import("@tanstack/react-query")

// The screen and the pane bind the playlists keys.
registerAllActions()

function seedTags(
	uuid: string,
	record: {
		title?: string | null
		artist?: string | null
		album?: string | null
		durationSec?: number | null
		cover?: boolean
		parsed?: boolean
	}
): void {
	fakeKv.set(
		trackTagsKey(uuid),
		stringifyEnvelope({ title: null, artist: null, album: null, durationSec: null, cover: false, parsed: true, at: 0, ...record })
	)
}

function playlist(overrides: Partial<Playlist> = {}): Playlist {
	return { uuid: "p1", name: "Road trip", created: 0, updated: Date.now(), files: [], ...overrides }
}

function file(uuid: string, name: string, size: number): PlaylistFile {
	return { uuid, name, mime: "audio/mpeg", size, bucket: "", key: "", version: 2, chunks: 1, region: "", playlist: "p1" }
}

function pending() {
	return { status: "pending" as const, data: undefined }
}

function success(entries: PlaylistEntry[]) {
	return { status: "success" as const, data: entries }
}

function renderSplitView(selectedUuid?: string) {
	router.uuidParam = selectedUuid

	return render(createElement("div", null, createElement(PlaylistsSidebar), createElement(PlaylistsScreen, { selectedUuid })))
}

// jsdom lays nothing out and mints no object URLs.
beforeEach(() => {
	// The pane is 600px tall.
	mockViewportHeight(element => element.classList.contains("overflow-y-auto"), 600)
	vi.spyOn(URL, "createObjectURL").mockImplementation(blob => `blob:${String((blob as Blob).size)}`)
	vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
})

afterEach(() => {
	cleanup()
	vi.clearAllMocks()
	useAudioStore.setState({ queue: [], currentIndex: 0 })
	resetTrackTags()
	fakeKv.clear()
	lastOpened.stored = null
})

const TWO: PlaylistEntry[] = [
	{ status: "ok", playlist: playlist({ uuid: "p1", name: "Road trip", files: [file("f1", "Intro.mp3", 4_000_000)] }) },
	{
		status: "ok",
		playlist: playlist({ uuid: "p2", name: "Focus", files: [file("f2", "Highway.flac", 1_000), file("f3", "Outro.mp3", 2_000)] })
	}
]

// The rail's /playlists entry routes straight to this split view: the shell's PlaylistsSidebar beside
// the route's PlaylistsScreen (route files are thin wrappers, so the two components are the units here).
describe("playlists split view", () => {
	it("titles the sidebar and shows a create action when no playlists exist", () => {
		usePlaylistsQuery.mockReturnValue(success([]))

		renderSplitView()

		expect(screen.getByRole("heading", { name: "Playlists" })).toBeTruthy()
		expect(screen.getByText("No playlists yet")).toBeTruthy()
		expect(screen.getByRole("button", { name: "Create playlist" })).toBeTruthy()
		expect(screen.getByRole("button", { name: "New playlist" })).toBeTruthy()
	})

	it("links a sidebar row per playlist with its track count", () => {
		usePlaylistsQuery.mockReturnValue(success(TWO))

		renderSplitView()

		// A row's accessible name folds in its meta line ("Road trip1 track · Just now") — prefix-matched.
		expect(screen.getByRole("link", { name: /^Road trip/ }).getAttribute("href")).toBe("/playlists/p1")
		expect(screen.getByRole("link", { name: /^Focus/ }).textContent).toContain("2 tracks")
	})

	it("writes a fresh update time to fit its place: alone in the row, inside a sentence in the pane", () => {
		usePlaylistsQuery.mockReturnValue(success(TWO))

		renderSplitView()

		expect(screen.getByRole("link", { name: /^Road trip/ }).textContent).toContain("· Just now")
		expect(screen.getByRole("region", { name: "Road trip" }).textContent).toContain("Updated just now")
	})

	it("selects the first playlist when no param is given", () => {
		usePlaylistsQuery.mockReturnValue(success(TWO))

		renderSplitView()

		expect(screen.getByRole("heading", { level: 1, name: "Road trip" })).toBeTruthy()
		expect(screen.getByRole("link", { name: /^Road trip/ }).getAttribute("aria-current")).toBe("page")
		expect(screen.getByRole("link", { name: /^Focus/ }).getAttribute("aria-current")).toBeNull()
	})

	it("shows the playlist the param names, with its tracks and total size", () => {
		usePlaylistsQuery.mockReturnValue(success(TWO))

		renderSplitView("p2")

		const pane = screen.getByRole("region", { name: "Focus" })

		expect(within(pane).getByRole("heading", { level: 1, name: "Focus" })).toBeTruthy()
		expect(within(pane).getByText(/2 tracks · 2\.93 KiB/)).toBeTruthy()
		expect(within(pane).getByRole("button", { name: "Highway.flac" })).toBeTruthy()
		expect(within(pane).getByRole("button", { name: "Outro.mp3" })).toBeTruthy()
		expect(screen.getByRole("link", { name: /^Focus/ }).getAttribute("aria-current")).toBe("page")
	})

	// The rail links here bare, and a reload of the bare route lands here too.
	it("reopens the playlist shown last when no param is given", () => {
		lastOpened.stored = "p2"
		usePlaylistsQuery.mockReturnValue(success(TWO))

		renderSplitView()

		expect(screen.getByRole("heading", { level: 1, name: "Focus" })).toBeTruthy()
		expect(screen.getByRole("link", { name: /^Focus/ }).getAttribute("aria-current")).toBe("page")
	})

	it("falls back to the first playlist when the one shown last is gone", () => {
		lastOpened.stored = "deleted"
		usePlaylistsQuery.mockReturnValue(success(TWO))

		renderSplitView()

		expect(screen.getByRole("heading", { level: 1, name: "Road trip" })).toBeTruthy()
		expect(lastOpened.remember).toHaveBeenCalledWith("playlists", "p1")
	})

	it("remembers the playlist it shows", () => {
		usePlaylistsQuery.mockReturnValue(success(TWO))

		renderSplitView("p2")

		expect(lastOpened.remember).toHaveBeenCalledWith("playlists", "p2")
	})

	// Neither the first playlist nor a remembered one is shown, or remembered, before the choice is known.
	it("waits for the remembered playlist before showing any", () => {
		lastOpened.stored = undefined
		usePlaylistsQuery.mockReturnValue(success(TWO))

		renderSplitView()

		expect(screen.queryByRole("heading", { level: 1 })).toBeNull()
		expect(screen.getByRole("link", { name: /^Road trip/ }).getAttribute("aria-current")).toBeNull()
		expect(lastOpened.remember).not.toHaveBeenCalled()
	})

	it("falls back to the first playlist for a stale param", () => {
		usePlaylistsQuery.mockReturnValue(success(TWO))

		renderSplitView("gone")

		expect(screen.getByRole("heading", { level: 1, name: "Road trip" })).toBeTruthy()
	})

	it("renders a degraded entry muted and not as a link, and never selects it", () => {
		usePlaylistsQuery.mockReturnValue(success([{ status: "degraded", fileUuid: "d1", name: "Broken" }, ...TWO]))

		renderSplitView()

		expect(screen.getByText("Broken")).toBeTruthy()
		expect(screen.getByText("Couldn't load")).toBeTruthy()
		expect(screen.queryByRole("link", { name: /^Broken/ })).toBeNull()
		expect(screen.getByRole("heading", { level: 1, name: "Road trip" })).toBeTruthy()
	})

	it("queues one track from its row's menu, next or at the end", async () => {
		usePlaylistsQuery.mockReturnValue(success(TWO))

		renderSplitView("p2")

		const [, , second] = within(screen.getByRole("region", { name: "Focus" })).getAllByRole("row")
		const trigger = second ? within(second).getByRole("button", { name: "Track actions" }) : null

		if (trigger === null) {
			throw new Error("no track menu")
		}

		await act(async () => {
			trigger.focus()
			fireEvent.keyDown(trigger, { key: "ArrowDown" })
			await Promise.resolve()
		})
		fireEvent.click(await screen.findByRole("menuitem", { name: "Play next" }))

		expect(queueTracks).toHaveBeenCalledOnce()
		expect(queueTracks.mock.calls[0]?.[0]).toMatchObject([{ uuid: "f3" }])
		expect(queueTracks.mock.calls[0]?.[1]).toBe("next")
	})

	it("queues a whole playlist from its menu", async () => {
		usePlaylistsQuery.mockReturnValue(success(TWO))

		renderSplitView("p2")

		const trigger = within(screen.getByRole("region", { name: "Focus" })).getByRole("button", { name: "Playlist options" })

		await act(async () => {
			trigger.focus()
			fireEvent.keyDown(trigger, { key: "ArrowDown" })
			await Promise.resolve()
		})
		fireEvent.click(await screen.findByRole("menuitem", { name: "Add to queue" }))

		expect(queuePlaylist).toHaveBeenCalledOnce()
		expect(queuePlaylist.mock.calls[0]?.[1]).toBe("end")
	})

	it("marks the playing track's row", () => {
		usePlaylistsQuery.mockReturnValue(success(TWO))
		useAudioStore.setState({
			queue: [{ uuid: "f3", name: "Outro.mp3", mime: "audio/mpeg", contentType: "audio/mpeg", file: {} as never }],
			currentIndex: 0
		})

		renderSplitView("p2")

		// [0] is the header row.
		const [, first, second] = within(screen.getByRole("region", { name: "Focus" })).getAllByRole("row")

		expect(first && within(first).queryByText("Now playing")).toBeNull()
		expect(second && within(second).getByText("Now playing")).toBeTruthy()
	})

	it("shows a known track's title, artist, album and duration in its row", async () => {
		usePlaylistsQuery.mockReturnValue(success(TWO))
		seedTags("f2", { title: "Night Drive", artist: "The Band", album: "Roads", durationSec: 245 })

		renderSplitView("p2")

		const pane = screen.getByRole("region", { name: "Focus" })
		const row = within(await within(pane).findByRole("button", { name: /Night Drive/ }))
			.getByText("The Band")
			.closest("tr")

		expect(row && within(row).getByText("Roads")).toBeTruthy()
		expect(row && within(row).getByText("4:05")).toBeTruthy()
	})

	it("falls back to the file name and an unknown artist for a file the parser could not read", async () => {
		usePlaylistsQuery.mockReturnValue(success(TWO))
		seedTags("f3", { parsed: false })

		renderSplitView("p2")

		const pane = screen.getByRole("region", { name: "Focus" })

		const button = await within(pane).findByRole("button", { name: /^Outro\.mp3/ })

		await waitFor(() => {
			expect(within(button).getByText("Unknown artist")).toBeTruthy()
		})
	})

	it("shows skeletons, never a fallback, while a track's tags are still to be read", async () => {
		usePlaylistsQuery.mockReturnValue(success(TWO))
		seedTags("f3", { title: "Known" })

		const { container } = renderSplitView("p2")

		await within(screen.getByRole("region", { name: "Focus" })).findByRole("button", { name: /Known/ })

		// Highway.flac has no record: its artist, album and duration are skeletons.
		const row = screen.getByRole("button", { name: "Highway.flac" }).closest("tr")

		expect(row?.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(3)
		expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(3)
	})

	it("paints the hero with the first track's cover only once it is known, else the gradient", async () => {
		usePlaylistsQuery.mockReturnValue(success(TWO))
		seedTags("f1", { title: "Intro", cover: true })

		renderSplitView("p1")

		const hero = screen.getByRole("region", { name: "Road trip" }).querySelector("header")

		await waitFor(() => {
			expect(hero?.querySelector("img")?.getAttribute("src")).toMatch(/^blob:/)
		})

		cleanup()
		renderSplitView("p2")

		expect(screen.getByRole("region", { name: "Focus" }).querySelector("header img")).toBeNull()
	})

	it("shows loading spinners in both panes while the query is pending, not the empty state", () => {
		usePlaylistsQuery.mockReturnValue(pending())

		const { container } = renderSplitView()

		expect(screen.getByRole("heading", { name: "Playlists" })).toBeTruthy()
		expect(container.querySelectorAll('[data-slot="spinner"]').length).toBe(2)
		expect(screen.queryByText("No playlists yet")).toBeNull()
	})

	describe("drag-reordering a track", () => {
		function dropOnto(rowButtonName: string, movedUuid: string): void {
			const row = screen.getByRole("button", { name: rowButtonName }).closest("tr")

			if (row === null) {
				throw new Error("no row")
			}

			fireEvent.drop(row, { dataTransfer: { types: [TRACK_DRAG_TYPE], getData: () => movedUuid } })
		}

		it("shows the move as an activity naming the moved track", async () => {
			vi.mocked(reorderPlaylistFileAction).mockResolvedValue(playlist())
			usePlaylistsQuery.mockReturnValue(success(TWO))

			renderSplitView("p2")
			dropOnto("Highway.flac", "f3")

			expect(toast.mock.lastCall?.[0]).toBe("Moving Outro.mp3")
			await waitFor(() => {
				expect(toast.success).toHaveBeenCalledWith("Moved Outro.mp3", expect.anything())
			})
			expect(reorderPlaylistFileAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ uuid: "p2" }), "f3", "f2")
		})

		it("reports no move when the drop changed nothing", async () => {
			vi.mocked(reorderPlaylistFileAction).mockResolvedValue(null)
			usePlaylistsQuery.mockReturnValue(success(TWO))

			renderSplitView("p2")
			dropOnto("Highway.flac", "f3")

			await waitFor(() => {
				expect(toast.dismiss).toHaveBeenCalled()
			})
			expect(toast.success).not.toHaveBeenCalled()
		})

		it("says why a move failed", async () => {
			vi.mocked(reorderPlaylistFileAction).mockRejectedValue(plainErrorDTO("Disk full"))
			usePlaylistsQuery.mockReturnValue(success(TWO))

			renderSplitView("p2")
			dropOnto("Highway.flac", "f3")

			await waitFor(() => {
				expect(toast.error).toHaveBeenCalledWith("Couldn't move Outro.mp3", expect.objectContaining({ description: "Disk full" }))
			})
		})
	})
})

describe("moving a track by key", () => {
	function pressUp(rowButtonName: string): void {
		const button = screen.getByRole("button", { name: rowButtonName })

		act(() => {
			button.focus()
		})
		fireEvent.keyDown(button, {
			key: "ArrowUp",
			code: "ArrowUp",
			altKey: true,
			shiftKey: true
		})
	}

	it("moves by step, wherever the row is shown", async () => {
		vi.mocked(movePlaylistTrackAction).mockResolvedValue(playlist())
		usePlaylistsQuery.mockReturnValue(success(TWO))

		renderSplitView("p2")
		pressUp("Outro.mp3")
		pressUp("Outro.mp3")

		await waitFor(() => {
			expect(toast.success).toHaveBeenCalledTimes(2)
		})
		expect(vi.mocked(movePlaylistTrackAction).mock.calls.map(([, uuid, step]) => [uuid, step])).toEqual([
			["f3", -1],
			["f3", -1]
		])
	})

	it("reports no move when the track was already at the end", async () => {
		vi.mocked(movePlaylistTrackAction).mockResolvedValue(null)
		usePlaylistsQuery.mockReturnValue(success(TWO))

		renderSplitView("p2")
		pressUp("Highway.flac")

		await waitFor(() => {
			expect(toast.dismiss).toHaveBeenCalled()
		})
		expect(toast.success).not.toHaveBeenCalled()
	})
})

describe("removing tracks", () => {
	it("keeps each row busy until its own removal is saved", async () => {
		const saves: (() => void)[] = []

		vi.mocked(removeTracksFromPlaylistAction).mockImplementation(
			() =>
				new Promise(resolve => {
					saves.push(() => {
						resolve(null)
					})
				})
		)
		usePlaylistsQuery.mockReturnValue(success(TWO))

		renderSplitView("p2")

		const buttons = () =>
			within(screen.getByRole("region", { name: "Focus" })).getAllByRole<HTMLButtonElement>("button", {
				name: "Remove from playlist"
			})
		const busy = () => buttons().map(button => button.disabled)

		for (const button of buttons()) {
			fireEvent.click(button)
		}

		expect(busy()).toEqual([true, true])

		await act(async () => {
			saves[0]?.()
			await Promise.resolve()
		})

		expect(busy()).toEqual([false, true])
	})
})

// Every playlist write is off offline, so the palette leaves it out; playing stays.
describe("playlists keys offline", () => {
	afterEach(() => {
		onlineManager.setOnline(true)
	})

	it("newPlaylist, rename, delete, addTracks and the track moves are not offered while offline, and are again once online", () => {
		usePlaylistsQuery.mockReturnValue(success(TWO))

		const { container } = renderSplitView("p2")
		const row = container.querySelector("tbody button")

		expect(row).not.toBeNull()

		const page = ["playlists.newPlaylist", "playlists.rename", "playlists.delete", "playlists.addTracks"]
		const moves = ["playlists.moveTrackUp", "playlists.moveTrackDown"]
		const offered = () => [...liveActionIds(null), ...liveActionIds(row)]

		for (const id of [...page, ...moves]) {
			expect(offered()).toContain(id)
		}

		act(() => {
			onlineManager.setOnline(false)
		})

		for (const id of [...page, ...moves]) {
			expect(offered()).not.toContain(id)
		}

		expect(offered()).toContain("playlists.play")

		act(() => {
			onlineManager.setOnline(true)
		})

		for (const id of [...page, ...moves]) {
			expect(offered()).toContain(id)
		}
	})
})
