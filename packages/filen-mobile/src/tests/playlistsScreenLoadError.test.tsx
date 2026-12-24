// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { cleanup, fireEvent, render } from "@testing-library/react"
import { createElement, Fragment, type ReactNode } from "react"

const mocks = vi.hoisted(() => ({
	query: {
		status: "pending" as string,
		data: undefined as unknown,
		refetch: vi.fn(async () => {})
	}
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("expo-crypto", () => ({ randomUUID: () => "uuid" }))
vi.mock("@/features/audio/audio", () => ({ default: {} }))
vi.mock("@/features/audio/queries/usePlaylists.query", () => ({ default: () => mocks.query }))
vi.mock("@/features/audio/playlistsSelect", () => ({ usePlaylistSelectOptions: () => null }))
vi.mock("@/features/audio/components/playlistRow", () => ({
	default: ({ playlist }: { playlist: { name: string } }) => createElement("span", null, playlist.name)
}))
vi.mock("@/hooks/useOnUnmountWithLatest", () => ({ default: () => {} }))
vi.mock("@/hooks/useClearSelectionOnFocusChange", () => ({ default: () => {} }))
vi.mock("@/lib/router", () => ({ router: { back: vi.fn() } }))
vi.mock("@/lib/events", () => ({ default: { emit: vi.fn() } }))
vi.mock("@/lib/promptFlow", () => ({ inputPrompt: vi.fn() }))
vi.mock("@/lib/bulkOps", () => ({ runBulk: vi.fn() }))
vi.mock("@/components/ui/fullScreenLoadingModal", () => ({ runWithLoading: vi.fn() }))
vi.mock("@/components/ui/selectAllMenuButton", () => ({ selectAllMenuButton: vi.fn() }))
vi.mock("@/components/ui/settingsHeader", () => ({
	default: ({ search }: { search: { onChangeText: (text: string) => void } }) =>
		createElement("input", { onChange: (event: { target: { value: string } }) => search.onChangeText(event.target.value) })
}))
vi.mock("@/components/ui/safeAreaView", () => ({ ScreenBody: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@/components/ui/button", () => ({
	default: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => createElement("button", { onClick: onPress }, children)
}))
vi.mock("@/components/ui/listEmpty", () => ({
	default: ({ title, action }: { title: string; action?: ReactNode }) => createElement("div", null, title, action),
	NoResultsEmpty: () => createElement("div", null, "no_results"),
	LoadErrorEmpty: ({ title, onRetry }: { title: string; onRetry: () => void }) =>
		createElement("div", null, title, createElement("button", { onClick: onRetry }, "try_again"))
}))
vi.mock("@/components/ui/virtualList", () => ({
	default: ({
		data,
		loading,
		emptyComponent,
		renderItem,
		keyExtractor
	}: {
		data: { uuid: string }[]
		loading: boolean
		emptyComponent: () => ReactNode
		renderItem: (info: { item: { uuid: string } }) => ReactNode
		keyExtractor: (item: { uuid: string }) => string
	}) => {
		if (loading) {
			return createElement("div", null, "loading")
		}

		if (data.length === 0) {
			return createElement("div", null, emptyComponent())
		}

		return data.map(item => createElement(Fragment, { key: keyExtractor(item) }, renderItem({ item })))
	}
}))

import Playlists from "@/features/audio/screens/playlists"

const PLAYLIST = { uuid: "pl", name: "Road trip", created: 1, updated: 1, files: [] }

beforeEach(() => {
	vi.clearAllMocks()
	mocks.query.status = "error"
	mocks.query.data = undefined
})

afterEach(() => {
	cleanup()
})

describe("Playlists screen when loading failed", () => {
	it("shows the load error instead of 'no playlists', and retries", () => {
		const { container, getByText } = render(<Playlists />)

		expect(container.textContent).toContain("could_not_load_playlists")
		expect(container.textContent).not.toContain("no_playlists")
		expect(container.textContent).not.toContain("create_playlist")

		fireEvent.click(getByText("try_again"))

		expect(mocks.query.refetch).toHaveBeenCalledTimes(1)
	})

	it("keeps the load error while searching", () => {
		const { container } = render(<Playlists />)
		const input = container.querySelector("input")

		if (!input) {
			throw new Error("no search input")
		}

		fireEvent.change(input, { target: { value: "road" } })

		expect(container.textContent).toContain("could_not_load_playlists")
		expect(container.textContent).not.toContain("no_results")
	})

	it("keeps 'no playlists' for a cached empty list", () => {
		mocks.query.data = []

		const { container } = render(<Playlists />)

		expect(container.textContent).toContain("no_playlists")
		expect(container.textContent).not.toContain("could_not_load_playlists")
	})

	it("keeps showing cached playlists", () => {
		mocks.query.data = [PLAYLIST]

		const { container } = render(<Playlists />)

		expect(container.textContent).toContain("Road trip")
		expect(container.textContent).not.toContain("could_not_load_playlists")
	})
})

describe("Playlists screen when loading succeeded", () => {
	it("says 'no results' when a search matches nothing", () => {
		mocks.query.status = "success"
		mocks.query.data = [PLAYLIST]

		const { container } = render(<Playlists />)
		const input = container.querySelector("input")

		if (!input) {
			throw new Error("no search input")
		}

		fireEvent.change(input, { target: { value: "zzz" } })

		expect(container.textContent).toContain("no_results")
	})
	it.each([
		["composed", "NFC"],
		["decomposed", "NFD"]
	])("finds a playlist name in either Unicode form with a %s query", (_, form) => {
		mocks.query.status = "success"
		mocks.query.data = [
			PLAYLIST,
			{ ...PLAYLIST, uuid: "nfc", name: "Été 1".normalize("NFC") },
			{ ...PLAYLIST, uuid: "nfd", name: "Été 2".normalize("NFD") }
		]

		const { container } = render(<Playlists />)
		const input = container.querySelector("input")

		if (!input) {
			throw new Error("no search input")
		}

		fireEvent.change(input, { target: { value: "été".normalize(form) } })

		const shown = container.textContent?.normalize("NFC")

		expect(shown).toContain("Été 1".normalize("NFC"))
		expect(shown).toContain("Été 2".normalize("NFC"))
		expect(shown).not.toContain(PLAYLIST.name)
	})
})
