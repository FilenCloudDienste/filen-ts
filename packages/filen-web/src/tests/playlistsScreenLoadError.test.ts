// @vitest-environment jsdom

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement, type ReactNode } from "react"
import "@/lib/i18n"
import type { PlaylistEntry } from "@/features/audio/queries/playlists"
import { plainErrorDTO } from "@/lib/sdk/errors"

// A failed playlists read says why and offers a retry, as the contacts list does.

const { usePlaylistsQuery, settled } = vi.hoisted(() => ({ usePlaylistsQuery: vi.fn(), settled: new Set<string>() }))

vi.mock("@/features/audio/queries/playlists", () => ({ usePlaylistsQuery }))
vi.mock("@/features/audio/lib/playlists", () => ({
	isSettledPlaylistEntry: (entry: PlaylistEntry) => entry.status === "ok" || settled.has(entry.fileUuid)
}))
vi.mock("@/features/shell/lib/lastOpened", () => ({ useLastOpened: () => null, rememberLastOpened: vi.fn() }))
vi.mock("@/features/audio/lib/playlistPlayback", () => ({ startPlaylist: vi.fn(), startShuffledPlaylist: vi.fn() }))
vi.mock("@/features/audio/components/playlistDialogsHost", () => ({ PlaylistDialogsHost: () => null }))
vi.mock("@/features/audio/components/playlistPane", () => ({
	PlaylistPane: ({ playlist }: { playlist: { name: string } }) => createElement("h1", null, playlist.name)
}))
vi.mock("@/features/audio/components/playlistMenu", () => ({ PlaylistMenuContent: () => null }))
vi.mock("@/features/audio/hooks/useTrackMetadata", () => ({ useKnownCoverUrl: () => null }))
vi.mock("@/features/shell/components/sidebarPanel", () => ({
	ResizableSidebarPanel: ({ children }: { children: ReactNode }) => createElement("nav", null, children)
}))
vi.mock("@tanstack/react-router", () => ({
	Link: ({ children }: { children: ReactNode }) => createElement("a", { href: "/playlists" }, children),
	useParams: () => undefined
}))

const { PlaylistsScreen } = await import("@/features/audio/screens/playlists")
const { PlaylistsSidebar } = await import("@/features/audio/components/playlistsSidebar")
const { PLAYLISTS_ACTIONS } = await import("@/features/audio/lib/playlistKeymap")
const { registerAction } = await import("@/lib/keymap/registry")

beforeAll(() => {
	for (const def of PLAYLISTS_ACTIONS) {
		registerAction(def)
	}
})

afterEach(() => {
	cleanup()
	settled.clear()
})

const ROAD_TRIP: PlaylistEntry = {
	status: "ok",
	playlist: { uuid: "p1", name: "Road trip", created: 0, updated: 0, files: [] }
}
const BROKEN: PlaylistEntry = { status: "degraded", fileUuid: "d1", name: "Broken" }
const GARBLED: PlaylistEntry = { status: "degraded", fileUuid: "d2", name: "Garbled" }

describe("PlaylistsScreen load error", () => {
	it("shows the reason and a Try again button that reads the list again", () => {
		const refetch = vi.fn(() => Promise.resolve())

		usePlaylistsQuery.mockReturnValue({ status: "error", data: undefined, error: plainErrorDTO("Disk full"), refetch })

		render(createElement(PlaylistsScreen, { selectedUuid: undefined }))

		expect(screen.getByText("Disk full")).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "Try again" }))

		expect(refetch).toHaveBeenCalledOnce()
	})
	it("shows the reason in the sidebar", () => {
		usePlaylistsQuery.mockReturnValue({ status: "error", data: undefined, error: plainErrorDTO("Disk full"), refetch: vi.fn() })

		render(createElement(PlaylistsSidebar))

		expect(screen.getByText("Disk full")).toBeTruthy()
	})

	it("keeps the loaded playlists up when a refresh fails, in the pane and the sidebar", () => {
		usePlaylistsQuery.mockReturnValue({ status: "error", data: [ROAD_TRIP], error: plainErrorDTO("Disk full"), refetch: vi.fn() })

		render(createElement("div", null, createElement(PlaylistsSidebar), createElement(PlaylistsScreen, { selectedUuid: undefined })))

		expect(screen.getByRole("heading", { level: 1, name: "Road trip" })).toBeTruthy()
		expect(screen.getByRole("link", { name: /^Road trip/ })).toBeTruthy()
		expect(screen.queryByText("Disk full")).toBeNull()
	})
})

describe("PlaylistsScreen with no readable playlist", () => {
	it("says they could not be loaded and reads them again, rather than that none exist", () => {
		const refetch = vi.fn(() => Promise.resolve())

		usePlaylistsQuery.mockReturnValue({ status: "success", data: [BROKEN], refetch, isFetching: false })

		const { rerender } = render(createElement(PlaylistsScreen, { selectedUuid: undefined }))

		expect(screen.queryByText("No playlists yet")).toBeNull()
		expect(screen.getByText("Couldn't load")).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "Try again" }))

		expect(refetch).toHaveBeenCalledOnce()

		usePlaylistsQuery.mockReturnValue({ status: "success", data: [BROKEN], refetch, isFetching: true })
		rerender(createElement(PlaylistsScreen, { selectedUuid: undefined }))

		expect(screen.getByRole("button", { name: "Try again" }).hasAttribute("disabled")).toBe(true)
	})

	it("offers no retry when another read would give the same", () => {
		settled.add("d1").add("d2")
		usePlaylistsQuery.mockReturnValue({ status: "success", data: [BROKEN, GARBLED], refetch: vi.fn(), isFetching: false })

		render(createElement(PlaylistsScreen, { selectedUuid: undefined }))

		expect(screen.getByText("Couldn't load")).toBeTruthy()
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull()
	})

	it("keeps the empty state when there are none", () => {
		usePlaylistsQuery.mockReturnValue({ status: "success", data: [], refetch: vi.fn(), isFetching: false })

		render(createElement(PlaylistsScreen, { selectedUuid: undefined }))

		expect(screen.getByText("No playlists yet")).toBeTruthy()
	})
})
