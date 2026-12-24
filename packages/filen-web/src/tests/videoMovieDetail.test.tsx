// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { deriveWatchState, itemKey, type HomeEntry, type ItemRec, type VideoProbe } from "@filen/shared/videos"
import "@/lib/i18n"
import { formatClockTime } from "@/lib/formatDate"
import type { VideoPartView, VideoTitleDetail } from "@/workers/videoIndex/view.logic"
import { title } from "@/tests/support/videoHome"

// The movie page from what its queries hold: a stack's length, a video without sound, and what Download takes.

const NOW = Date.UTC(2026, 9, 1, 12)

interface PageState {
	probe: VideoProbe | null | undefined
	stored: Map<string, VideoProbe>
	storedPending: boolean
	storedUuids: readonly string[]
	nfo: { runtimeMinutes: number; plot: string | null; cast: [] } | null
	items: Record<string, ItemRec>
	entries: Map<string, HomeEntry>
}

const { state, downloadVideoFile } = vi.hoisted(() => {
	const initial: PageState = {
		probe: undefined,
		stored: new Map(),
		storedPending: false,
		storedUuids: [],
		nfo: null,
		items: {},
		entries: new Map()
	}

	return { state: initial, downloadVideoFile: vi.fn(() => Promise.resolve(true)) }
})

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }))
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }))
vi.mock("@/lib/useNowMinute", () => ({ useNowMinute: () => NOW }))
vi.mock("@/features/videos/lib/watchState", () => ({ watchState: { markWatched: vi.fn(), markUnwatched: vi.fn() } }))
vi.mock("@/features/videos/lib/titleActions", () => ({ downloadVideoFile, revealVideoFile: vi.fn() }))
vi.mock("@/features/videos/queries/library", () => ({ editLibraryConfig: vi.fn() }))
vi.mock("@/features/videos/hooks/useTitleWatch", () => ({
	useTitleWatch: () => ({ entries: state.entries, doc: { v: 1, items: state.items, series: {} } })
}))
vi.mock("@/features/videos/queries/detail", () => ({
	useDetailProbeQuery: () => ({ data: state.probe, isError: false }),
	useNfoQuery: () => ({ data: state.nfo, isPending: false }),
	useLadderBadgesQuery: () => ({ data: undefined }),
	useStoredProbesQuery: (uuids: readonly string[]) => {
		state.storedUuids = uuids

		return { data: state.storedPending ? undefined : state.stored, isPending: state.storedPending }
	}
}))
vi.mock("@/features/videos/components/detail/extrasShelf", () => ({ ExtrasShelf: () => null }))
vi.mock("@/features/videos/components/detail/detailHeader", async original => ({
	...(await original<typeof import("@/features/videos/components/detail/detailHeader")>()),
	DetailHeader: ({ menu, meta, actions }: { menu: React.ReactNode; meta: React.ReactNode; actions: React.ReactNode }) => (
		<div>
			{menu}
			{meta}
			{actions}
		</div>
	)
}))

import { MovieDetail } from "@/features/videos/components/detail/movieDetail"
import { TooltipProvider } from "@/components/ui/tooltip"

function part(id: string, patch: Partial<VideoPartView> = {}): VideoPartView {
	return {
		file: { stableUuid: `${id}-v`, uuid: `${id}-u`, name: `${id}.mkv`, size: 100 },
		container: "mkv",
		unsupported: false,
		height: 0,
		subtitles: [],
		nfo: null,
		thumb: null,
		edl: null,
		...patch
	}
}

function probe(durationSec: number, patch: Partial<VideoProbe> = {}): VideoProbe {
	return {
		v: 1,
		container: "mkv",
		durationSec,
		index: null,
		video: null,
		audio: [],
		subs: [],
		chapters: [],
		cover: null,
		partial: false,
		...patch
	}
}

function movie(versions: { label: string; parts: VideoPartView[] }[]): Extract<VideoTitleDetail, { kind: "movie" | "other" }> {
	return { kind: "movie", title: title("movie"), versions, extras: [], nfo: null } as unknown as Extract<
		VideoTitleDetail,
		{ kind: "movie" | "other" }
	>
}

function show(versions: { label: string; parts: VideoPartView[] }[]): void {
	render(
		<TooltipProvider>
			<MovieDetail
				detail={movie(versions)}
				headerMode="band"
				onBack={() => undefined}
				onEdit={() => undefined}
				onSetAs={() => undefined}
			/>
		</TooltipProvider>
	)
}

function endsAt(seconds: number): string {
	return `Ends at ${formatClockTime(NOW + seconds * 1000)}`
}

const STACK = [{ label: "", parts: [part("cd1"), part("cd2")] }]

function recorded(pos: number, dur: number, stackPart: number): Record<string, ItemRec> {
	return { [itemKey("cd1-v")]: { p: { t: 1, d: "dev", pos, dur, lp: 1, u: "cd1-u", sz: 100, part: stackPart } } }
}

// The record with the resume point the page derives from it.
function resumed(pos: number, dur: number, stackPart: number): void {
	state.items = recorded(pos, dur, stackPart)

	const derived = deriveWatchState({
		rec: state.items[itemKey("cd1-v")],
		file: { uuid: "cd1-u", size: 100, durationSec: state.probe?.durationSec ?? null }
	})

	state.entries = new Map([["cd1-v", { video: { id: "cd1-v" }, state: derived, group: "movie" } as unknown as HomeEntry]])
}

beforeEach(() => {
	Object.assign(state, {
		probe: undefined,
		stored: new Map(),
		storedPending: false,
		storedUuids: [],
		nfo: null,
		items: {},
		entries: new Map()
	})
})

afterEach(cleanup)

describe("MovieDetail of a stack", () => {
	it("shows the length of all parts, and part 1's own badges", () => {
		state.probe = probe(3720, { audio: [{ ch: 6, def: true }] as unknown as VideoProbe["audio"] })
		state.stored = new Map([["cd2-u", probe(3780, { audio: [{ ch: 8, def: true }] as unknown as VideoProbe["audio"] })]])
		show(STACK)

		expect(state.storedUuids).toEqual(["cd2-u"])
		expect(screen.getByText("2h 5m · 5.1")).toBeTruthy()
		expect(screen.getByText(endsAt(7500))).toBeTruthy()
	})

	it("falls back to the recorded total, then to the NFO, and never to part 1's length", () => {
		state.probe = probe(3720)
		state.items = recorded(1800, 7500, 0)
		show(STACK)
		expect(screen.getByText(endsAt(7500))).toBeTruthy()

		cleanup()
		// The last part's own length.
		state.items = recorded(1800, 3780, 1)
		state.nfo = { runtimeMinutes: 124, plot: null, cast: [] }
		show(STACK)
		expect(screen.getByText(endsAt(124 * 60))).toBeTruthy()

		cleanup()
		state.items = {}
		state.nfo = null
		show(STACK)
		expect(screen.queryByText(/^Ends at/)).toBeNull()
		expect(screen.queryByText("1h 2m")).toBeNull()
	})

	it("ends after what is left of a position counted over the whole stack", () => {
		state.probe = probe(3720)
		state.stored = new Map([["cd2-u", probe(3780)]])
		resumed(5520, 7500, 1)
		show(STACK)

		expect(screen.getByText("33m left")).toBeTruthy()
		expect(screen.getByText(endsAt(1980))).toBeTruthy()
	})

	it("ends after what is left of the last part when the position was counted in that part", () => {
		state.probe = probe(3720)
		state.nfo = { runtimeMinutes: 124, plot: null, cast: [] }
		resumed(1800, 3780, 1)
		show(STACK)
		expect(screen.getByText("33m left")).toBeTruthy()
		expect(screen.getByText(endsAt(1980))).toBeTruthy()

		cleanup()
		state.stored = new Map([["cd2-u", probe(3780)]])
		show(STACK)
		expect(screen.getAllByText("2h 5m").length).toBeGreaterThan(0)
		expect(screen.getByText(endsAt(1980))).toBeTruthy()
	})

	it("gives no end for a position in a middle part that was recorded without a length", () => {
		state.probe = probe(3720)
		state.stored = new Map([
			["cd2-u", probe(3780)],
			["cd3-u", probe(3600)]
		])
		resumed(1800, 0, 1)
		show([{ label: "", parts: [part("cd1"), part("cd2"), part("cd3")] }])

		expect(screen.getByRole("button", { name: /^Resume/ })).toBeTruthy()
		expect(screen.queryByText(/^Ends at/)).toBeNull()
	})

	it("counts a position in the first part against the whole length", () => {
		state.probe = probe(3720)
		state.stored = new Map([["cd2-u", probe(3780)]])
		resumed(1800, 0, 0)
		show(STACK)

		expect(screen.getByText(endsAt(5700))).toBeTruthy()
	})

	it("holds the length's room while the other parts' probes are read", () => {
		state.probe = probe(3720)
		state.storedPending = true
		show(STACK)

		expect(screen.getByText("Ends at 00:00")).toBeTruthy()
		expect(screen.queryByText("1h 2m")).toBeNull()
	})

	it("asks for no other probe of a single file and keeps its length", () => {
		state.probe = probe(3720)
		show([{ label: "", parts: [part("movie")] }])

		expect(state.storedUuids).toEqual([])
		expect(screen.getByText(endsAt(3720))).toBeTruthy()
	})

	it("downloads every part of the version", async () => {
		state.probe = probe(3720)
		show(STACK)
		fireEvent.click(screen.getByRole("button", { name: /movie/i }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Download" }))

		expect(downloadVideoFile).toHaveBeenCalledExactlyOnceWith(["cd1-v", "cd2-v"])
	})
})

describe("MovieDetail of a video without sound", () => {
	it("says there is no audio", () => {
		state.probe = probe(3720, { subs: [{ codec: "subrip", lang: "en", kind: "text" }] as unknown as VideoProbe["subs"] })
		show([{ label: "", parts: [part("movie")] }])

		const audio = screen.getByRole("combobox", { name: "Audio" })

		expect(audio.textContent).toContain("No audio")
		expect(audio.textContent).not.toContain("-1")
	})
})
