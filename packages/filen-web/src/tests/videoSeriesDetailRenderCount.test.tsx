// @vitest-environment jsdom

import { createElement, type ComponentProps, type ComponentType, type ReactNode } from "react"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { transformFileSync } from "@babel/core"
import "@/lib/i18n"
import type { SeriesDetail as SeriesDetailComponent } from "@/features/videos/components/detail/seriesDetail"
import type { VideoEpisodeView, VideoSeasonView } from "@/workers/videoIndex/view.logic"

// What the series page's own controls cost in renders: the episode rows already mounted stay as they are. The tests run
// uncompiled, so the page and its watch hook are compiled here the way vite.config.ts compiles them, into a git-ignored
// directory inside the package (so the test runner transforms them and resolves aliases).

const { renders, compiledPath } = vi.hoisted(() => ({
	compiledPath: (name: string) => `${process.cwd()}/test-results/series-compiled-${String(process.pid)}/${name}.jsx`,
	renders: new Map<string, number>()
}))

vi.mock("@tanstack/react-router", () => {
	const navigate = vi.fn()

	return {
		useNavigate: () => navigate,
		Link: ({ children }: { children: ReactNode }) => createElement("a", { href: "#" }, children)
	}
})
vi.mock("@/features/videos/hooks/useTitleWatch", () => import(/* @vite-ignore */ compiledPath("useTitleWatch")))
vi.mock("@/features/videos/lib/watchState", () => {
	const snapshot = { doc: { v: 1, items: {}, series: {} }, loaded: true, unsynced: false, dirty: false, lastPlayedCeilingMs: undefined }

	return { watchState: { subscribe: () => () => undefined, getSnapshot: () => snapshot, markWatched: vi.fn(), markUnwatched: vi.fn() } }
})
vi.mock("@/features/videos/lib/probeService", () => ({ probeService: { peek: () => undefined } }))
vi.mock("@/features/videos/lib/records", () => ({ probeRecords: { get: () => Promise.resolve(null) } }))
// Every EpisodeRow render calls this once, with the slot the header doesn't use.
vi.mock("@/features/videos/hooks/useVideoArt", () => {
	const art = { kind: "none" }

	return {
		useVideoArt: ({ slot, stableUuid }: { slot: string; stableUuid: string | null }) => {
			if (slot === "s" && stableUuid !== null) {
				renders.set(stableUuid, (renders.get(stableUuid) ?? 0) + 1)
			}

			return art
		}
	}
})
vi.mock("@/features/videos/queries/detail", () => {
	const lastSeason = { data: null, isPending: false }
	const nfo = { data: null }

	return { useLastSeasonQuery: () => lastSeason, useNfoQuery: () => nfo, rememberSeason: vi.fn() }
})
vi.mock("@/features/shell/hooks/useIsNarrowViewport", () => ({ useIsNarrowViewport: () => false }))
vi.mock("@/features/videos/components/detail/titleMenu", () => ({ TitleMenu: () => null }))
vi.mock("@/features/videos/components/detail/episodeRows", () => ({
	EpisodeRows: ({ count, renderRow }: { count: number; renderRow: (index: number) => ReactNode }) =>
		createElement(
			"ul",
			null,
			Array.from({ length: count }, (_, index) => createElement("li", { key: index }, renderRow(index)))
		)
}))

import { title } from "@/tests/support/videoHome"

class InertIntersectionObserver {
	public observe(): void {
		// Never reports: nothing here depends on what is on screen.
	}

	public unobserve(): void {
		// Nothing to stop.
	}

	public disconnect(): void {
		// Nothing to stop.
	}
}

const COMPILED: readonly (readonly [string, string])[] = [
	["src/features/videos/components/detail/seriesDetail.tsx", "seriesDetail"],
	["src/features/videos/hooks/useTitleWatch.ts", "useTitleWatch"]
]

type SeriesDetailProps = ComponentProps<typeof SeriesDetailComponent>

let SeriesDetail: ComponentType<SeriesDetailProps>

beforeAll(async () => {
	mkdirSync(dirname(compiledPath("x")), { recursive: true })

	for (const [source, name] of COMPILED) {
		const result = transformFileSync(source, {
			babelrc: false,
			configFile: false,
			presets: ["@babel/preset-typescript"],
			plugins: ["@babel/plugin-syntax-jsx", "babel-plugin-react-compiler"]
		})

		writeFileSync(compiledPath(name), result?.code ?? "")
	}

	const compiled = (await import(/* @vite-ignore */ compiledPath("seriesDetail"))) as { SeriesDetail: typeof SeriesDetail }

	SeriesDetail = compiled.SeriesDetail
})

beforeEach(() => {
	vi.stubGlobal("IntersectionObserver", InertIntersectionObserver)
})

afterEach(() => {
	cleanup()
	vi.unstubAllGlobals()
})

afterAll(() => {
	rmSync(dirname(compiledPath("x")), { recursive: true, force: true })
})

function season(number: number): VideoSeasonView {
	const episodes = Array.from({ length: 5 }, (_, index): VideoEpisodeView => {
		const name = `s${String(number)}e${String(index + 1)}`

		return {
			season: number,
			episode: index + 1,
			episodeEnd: index + 1,
			date: 0,
			title: "",
			dateAdded: 0,
			versions: [
				{
					label: "",
					parts: [
						{
							file: { stableUuid: name, uuid: `${name}-u`, name: `${name}.mkv`, size: 1 },
							container: "mkv",
							unsupported: false,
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
	})

	return { number, dirUuid: `season-${String(number)}`, poster: null, backdrop: null, nfo: null, episodes }
}

function rendersOf(number: number): number {
	return [...renders].reduce((sum, [name, count]) => (name.startsWith(`s${String(number)}e`) ? sum + count : sum), 0)
}

describe("series page render counts", () => {
	it("leaves the mounted episode rows alone when Specials opens and when another season is chosen", () => {
		const props: SeriesDetailProps = {
			detail: {
				kind: "series",
				title: title("show", { kind: "series" }),
				seasons: [season(0), season(1), season(2)],
				extras: [],
				nfo: null
			},
			headerMode: "band",
			onBack: vi.fn(),
			onEdit: vi.fn()
		}

		render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(SeriesDetail, props)))
		expect(rendersOf(1)).toBeGreaterThan(0)
		renders.clear()

		fireEvent.click(screen.getByRole("button", { name: /^Specials/ }))
		expect(rendersOf(0)).toBeGreaterThan(0)
		expect(rendersOf(1)).toBe(0)
		renders.clear()

		fireEvent.click(screen.getByRole("tab", { name: /^Season 2/ }))
		expect(rendersOf(2)).toBeGreaterThan(0)
		expect([rendersOf(0), rendersOf(1)]).toEqual([0, 0])
	})
})
