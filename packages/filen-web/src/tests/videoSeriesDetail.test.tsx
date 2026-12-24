// @vitest-environment jsdom

import { createElement, useState, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { emptyWatchState, itemKey, markUnwatched, markWatched, type WatchStateDoc } from "@filen/shared/videos"
import "@/lib/i18n"

// A series' page: the season it opened on stays while its episodes are marked here or on another device, its header
// offers no Play for a file that can't be played, and its stills load within half a screen of the page's scroller.

interface FakeWatch {
	snapshot: { doc: WatchStateDoc; loaded: boolean; lastPlayedCeilingMs: number | undefined }
	listeners: Set<() => void>
	change: (stableUuids: readonly string[], played: boolean, loaded?: boolean) => void
}

const { watch, season, rememberSeason } = vi.hoisted(
	(): { watch: FakeWatch; season: { data: number | null; isPending: boolean }; rememberSeason: Mock } => ({
		watch: {
			snapshot: { doc: { v: 1, items: {}, series: {} }, loaded: true, lastPlayedCeilingMs: undefined },
			listeners: new Set(),
			change: () => undefined
		},
		season: { data: null, isPending: false },
		rememberSeason: vi.fn()
	})
)

vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => vi.fn(),
	Link: ({ children }: { children: ReactNode }) => createElement("a", { href: "#" }, children)
}))
vi.mock("@/features/videos/lib/watchState", () => ({
	watchState: {
		subscribe: (listener: () => void) => {
			watch.listeners.add(listener)

			return () => watch.listeners.delete(listener)
		},
		getSnapshot: () => watch.snapshot,
		markWatched: ({ stableUuids }: { stableUuids: readonly string[] }) => {
			watch.change(stableUuids, true, true)

			return Promise.resolve()
		},
		markUnwatched: ({ stableUuids }: { stableUuids: readonly string[] }) => {
			watch.change(stableUuids, false, true)

			return Promise.resolve()
		}
	}
}))
vi.mock("@/features/videos/lib/probeService", () => ({ probeService: { peek: () => undefined } }))
vi.mock("@/features/videos/lib/records", () => ({ probeRecords: { get: () => Promise.resolve(null) } }))
vi.mock("@/features/videos/hooks/useVideoArt", () => ({ useVideoArt: () => ({ kind: "none" }) }))
vi.mock("@/features/videos/queries/detail", () => ({
	useLastSeasonQuery: () => season,
	useNfoQuery: () => ({ data: null }),
	rememberSeason
}))
vi.mock("@/features/shell/hooks/useIsNarrowViewport", () => ({ useIsNarrowViewport: () => false }))
vi.mock("@/features/videos/components/detail/titleMenu", () => ({ TitleMenu: () => null }))
vi.mock("@/features/videos/components/detail/episodeRows", () => ({
	EpisodeRows: ({ count, renderRow }: { count: number; renderRow: (index: number) => ReactNode }) => (
		<ul>
			{Array.from({ length: count }, (_, index) => (
				<li key={index}>{renderRow(index)}</li>
			))}
		</ul>
	)
}))

import { SeriesDetail } from "@/features/videos/components/detail/seriesDetail"
import { TitleScrollContext } from "@/features/videos/lib/titleScroll"
import { WatchStateOpenedContext } from "@/features/videos/lib/watchStateOpened"
import { title } from "@/tests/support/videoHome"
import type { VideoEpisodeView, VideoTitleDetail } from "@/workers/videoIndex/view.logic"

type SeriesData = Extract<VideoTitleDetail, { kind: "series" }>

let edits = 0

watch.change = (stableUuids, played, loaded = watch.snapshot.loaded) => {
	const items = { ...watch.snapshot.doc.items }

	for (const stableUuid of stableUuids) {
		const key = itemKey(stableUuid)
		const stamp = { t: Date.now() * 1024 + edits++, d: "device" }

		items[key] = (played ? markWatched : markUnwatched)({ rec: items[key], stamp })
	}

	watch.snapshot = { ...watch.snapshot, loaded, doc: { ...watch.snapshot.doc, items } }

	for (const listener of watch.listeners) {
		listener()
	}
}

const observerRoots: { root: Element | Document | null | undefined; rootMargin: string | undefined }[] = []

class FakeIntersectionObserver {
	public readonly observe = vi.fn()
	public readonly unobserve = vi.fn()
	public readonly disconnect = vi.fn()

	public constructor(_callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
		observerRoots.push({ root: options?.root, rootMargin: options?.rootMargin })
	}
}

function episode(number: number, index: number, container = "mkv"): VideoEpisodeView {
	const name = `s${String(number)}e${String(index)}`

	return {
		season: number,
		episode: index,
		episodeEnd: index,
		date: 0,
		title: "",
		dateAdded: 0,
		versions: [
			{
				label: "",
				parts: [
					{
						file: { stableUuid: name, uuid: `${name}-u`, name: `${name}.${container}`, size: 1 },
						container,
						unsupported: container !== "mkv",
						height: 0,
						subtitles: [],
						nfo: null,
						thumb: null,
						edl: null
					}
				]
			}
		]
	}
}

function series(seasons: readonly VideoEpisodeView[][], unsupported = false): SeriesData {
	return {
		kind: "series",
		title: title("show", { kind: "series", title: "Show", unsupported }),
		seasons: seasons.map((episodes, index) => ({
			number: index + 1,
			dirUuid: `season-${String(index + 1)}`,
			poster: null,
			backdrop: null,
			nfo: null,
			episodes
		})),
		extras: [],
		nfo: null
	}
}

const TWO_SEASONS = series([
	[episode(1, 1), episode(1, 2)],
	[episode(2, 1), episode(2, 2)]
])

const client = new QueryClient()

function Page({ detail, opened = true }: { detail: SeriesData; opened?: boolean }) {
	const [scroller, setScroller] = useState<HTMLDivElement | null>(null)

	return (
		<QueryClientProvider client={client}>
			<div
				ref={setScroller}
				data-testid="scroller"
			>
				<WatchStateOpenedContext value={opened}>
					<TitleScrollContext value={scroller}>
						<SeriesDetail
							detail={detail}
							headerMode="band"
							onBack={vi.fn()}
							onEdit={vi.fn()}
						/>
					</TitleScrollContext>
				</WatchStateOpenedContext>
			</div>
		</QueryClientProvider>
	)
}

function selectedSeason(): string | null {
	return screen.getAllByRole("tab").find(tab => tab.getAttribute("aria-selected") === "true")?.textContent ?? null
}

async function chooseFromMenu(menu: string, item: string): Promise<void> {
	fireEvent.click(screen.getByRole("button", { name: menu }))
	fireEvent.click(await screen.findByRole("menuitem", { name: item }))
	await act(async () => {
		await Promise.resolve()
	})
}

beforeEach(() => {
	vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver)
	watch.snapshot = { doc: emptyWatchState(), loaded: true, lastPlayedCeilingMs: undefined }
	season.data = null
	season.isPending = false
	rememberSeason.mockClear()
	observerRoots.length = 0
})

afterEach(cleanup)

describe("the season shown", () => {
	it("stays when it is marked watched from its menu, and isn't stored as the season last viewed", async () => {
		render(<Page detail={TWO_SEASONS} />)
		expect(selectedSeason()).toContain("Season 1")

		await chooseFromMenu("More options for season 1", "Mark season watched")

		expect(selectedSeason()).toContain("Season 1")
		expect(screen.getByRole("tabpanel", { name: "Season 1" })).toBeTruthy()
		// Play moved on to the next season all the same.
		expect(screen.getByRole("button", { name: "Play S2E1" })).toBeTruthy()
		expect(rememberSeason).not.toHaveBeenCalled()

		cleanup()
		render(<Page detail={TWO_SEASONS} />)
		expect(selectedSeason()).toContain("Season 2")
	})

	it("stays, with the row's menu button, when its last episode is marked watched", async () => {
		render(<Page detail={TWO_SEASONS} />)

		const menu = screen.getByRole("button", { name: "More options for E2" })

		await chooseFromMenu("More options for E2", "Mark as watched")

		expect(selectedSeason()).toContain("Season 1")
		expect(menu.isConnected).toBe(true)
	})

	it("stays when the series is marked before the watch state has loaded", async () => {
		watch.snapshot = { ...watch.snapshot, loaded: false }
		watch.change(["s1e1", "s1e2", "s2e1"], true)
		render(<Page detail={TWO_SEASONS} />)
		expect(selectedSeason()).toContain("Season 2")

		fireEvent.click(screen.getByRole("button", { name: "Mark series watched" }))
		await act(async () => {
			await Promise.resolve()
		})

		expect(selectedSeason()).toContain("Season 2")
	})

	it("stays when another device's change arrives", () => {
		render(<Page detail={TWO_SEASONS} />)

		act(() => {
			watch.change(["s1e1", "s1e2"], true)
		})

		expect(selectedSeason()).toContain("Season 1")
	})

	it("follows Next Up until the watch state has loaded", () => {
		watch.snapshot = { ...watch.snapshot, loaded: false }
		render(<Page detail={TWO_SEASONS} />)
		expect(selectedSeason()).toContain("Season 1")

		act(() => {
			watch.change(["s1e1", "s1e2"], true, true)
		})
		expect(selectedSeason()).toContain("Season 2")

		act(() => {
			watch.change(["s1e2"], false)
		})
		expect(selectedSeason()).toContain("Season 2")
	})

	it("follows a save read while Videos is still opening, then stays", () => {
		const view = render(
			<Page
				detail={TWO_SEASONS}
				opened={false}
			/>
		)

		expect(selectedSeason()).toContain("Season 1")

		act(() => {
			watch.change(["s1e1", "s1e2"], true)
		})
		expect(selectedSeason()).toContain("Season 2")

		view.rerender(<Page detail={TWO_SEASONS} />)
		act(() => {
			watch.change(["s1e2"], false)
		})
		expect(selectedSeason()).toContain("Season 2")
	})

	it("stays when a special is marked while Videos is still opening", async () => {
		const withSpecials: SeriesData = {
			...TWO_SEASONS,
			seasons: [{ ...series([[episode(0, 1)]]).seasons[0], number: 0 } as SeriesData["seasons"][number], ...TWO_SEASONS.seasons]
		}

		season.data = 2
		render(
			<Page
				detail={withSpecials}
				opened={false}
			/>
		)
		expect(selectedSeason()).toContain("Season 2")

		fireEvent.click(screen.getByRole("button", { name: /^Specials/ }))

		const specialMenu = screen.getAllByRole("button", { name: "More options for E1" }).at(-1)

		fireEvent.click(specialMenu ?? document.body)
		fireEvent.click(await screen.findByRole("menuitem", { name: "Mark as watched" }))
		await act(async () => {
			await Promise.resolve()
		})
		act(() => {
			watch.change(["s1e1"], true)
		})

		expect(selectedSeason()).toContain("Season 2")
	})

	it("waits for the season last viewed", () => {
		season.isPending = true

		const view = render(<Page detail={TWO_SEASONS} />)

		season.isPending = false
		season.data = 2
		view.rerender(<Page detail={{ ...TWO_SEASONS }} />)

		expect(selectedSeason()).toContain("Season 2")
	})

	it("falls back when it is gone", () => {
		season.data = 3

		const three = series([[episode(1, 1)], [episode(2, 1)], [episode(3, 1)]])
		const view = render(<Page detail={three} />)

		expect(selectedSeason()).toContain("Season 3")
		view.rerender(<Page detail={{ ...three, seasons: three.seasons.slice(0, 2) }} />)
		expect(selectedSeason()).toContain("Season 1")
	})
})

describe("a series of files that can't be played", () => {
	it("disables Play, says why and offers no mark for the series or its season", () => {
		render(<Page detail={series([[episode(1, 1, "wmv"), episode(1, 2, "wmv")]], true)} />)

		expect(screen.getByRole("button", { name: "Play" }).hasAttribute("disabled")).toBe(true)
		expect(screen.getByText("WMV · Download to watch")).toBeTruthy()
		expect(screen.queryByRole("button", { name: "Mark series watched" })).toBeNull()
		expect(screen.getByText("Season 1")).toBeTruthy()
		expect(screen.queryByRole("button", { name: "More options for season 1" })).toBeNull()
	})

	it("does so for the episode Play is on in a series that has others", () => {
		watch.change(["s1e1"], true)
		render(<Page detail={series([[episode(1, 1), episode(1, 2, "mpg"), episode(1, 3)]])} />)

		expect(screen.getByRole("button", { name: "Play S1E2" }).hasAttribute("disabled")).toBe(true)
		expect(screen.getByText("MPG · Download to watch")).toBeTruthy()
		expect(screen.getByRole("button", { name: "Mark series watched" })).toBeTruthy()
	})

	it("leaves a playable one alone", () => {
		render(<Page detail={TWO_SEASONS} />)

		expect(screen.getByRole("button", { name: "Play" }).hasAttribute("disabled")).toBe(false)
		expect(screen.queryByText(/Download to watch/)).toBeNull()
	})
})

it("watches its rows against the page's scroller", () => {
	render(<Page detail={TWO_SEASONS} />)

	const near = observerRoots.filter(observer => observer.rootMargin === "50% 0px")

	expect(near).toEqual([{ root: screen.getByTestId("scroller"), rootMargin: "50% 0px" }])
})
