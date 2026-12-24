// @vitest-environment jsdom

import { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@/lib/i18n"
import type { VideoProbe } from "@filen/shared/videos"
import { withCode } from "@/tests/support/keys"
import type { PlayerSnapshot } from "@/features/videos/lib/player/playerController"
import type { VideoEpisodeView, VideoPartView, VideoTitleDetail, VideoTitleView, VideoVersionView } from "@/workers/videoIndex/view.logic"

// The Videos player's screen over a controller that only records what it is told: what it opens as the library changes
// around the open item, how its centre cards answer to playback started past them, and when it reads a subtitle file.

interface OpenCall {
	target: { key: string }
	start: string
	autoplay: boolean
}

interface FakeController {
	opens: OpenCall[]
	plays: number
	replays: number
	ended: (() => void) | null
	// An open keeps the probe of an item it opens again and names no audio track until the item plays, as the player does.
	keepsProbe: boolean
	set: (patch: Partial<PlayerSnapshot>) => void
	getSnapshot: () => PlayerSnapshot
}

const mocks = vi.hoisted(() => {
	const controller: { current: unknown } = { current: null }

	return {
		navigate: vi.fn(() => Promise.resolve()),
		controller,
		// What an open reports: held back in "loading" when a test drives it itself.
		openPhase: { current: "ready" },
		titles: new Map<string, unknown>(),
		details: new Map<string, unknown>(),
		readSubtitle: vi.fn((_track: { id: string }) => Promise.resolve({ status: "failed" })),
		readEncoding: vi.fn((): Promise<string | null> => Promise.resolve(null)),
		setSubtitleKind: vi.fn((_kind: string) => undefined)
	}
})

vi.mock("@tanstack/react-router", async importOriginal => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => mocks.navigate,
	useRouter: () => ({ history: { canGoBack: () => false, back: () => undefined } })
}))

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: {
		videoCatalogTitle: (id: string) => Promise.resolve(mocks.titles.get(id) ?? null),
		videoTitleDetail: (id: string) => Promise.resolve(mocks.details.get(id) ?? null)
	}
}))

vi.mock("@/features/videos/queries/library", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/videos/queries/library")>()),
	useVideoLibrary: () => ({ roots: [], loaded: true, version: 1, summary: null })
}))

vi.mock("@/features/videos/lib/player/sidecarReader", () => ({
	SidecarReader: class {
		public subtitle = mocks.readSubtitle
		public edl = () => Promise.resolve([])
		public smiClasses = () => Promise.resolve(null)
		public cancel = () => undefined
	},
	readSubtitleEncoding: mocks.readEncoding,
	saveSubtitleEncoding: vi.fn()
}))

vi.mock("@/features/videos/lib/player/playerController", () => {
	class PlayerController {
		public opens: OpenCall[] = []
		public plays = 0
		public replays = 0
		public ended: (() => void) | null = null
		public keepsProbe = false
		private video: HTMLVideoElement | null = null
		private readonly listeners = new Set<() => void>()
		private snapshot: PlayerSnapshot = {
			phase: "idle",
			target: null,
			part: 0,
			probe: null,
			playback: null,
			audioIndex: 0,
			partDurations: [],
			resumedAt: null,
			autoplayBlocked: false,
			epoch: 0,
			embeddedVersion: 0,
			embeddedTextBlocked: false
		}

		public constructor() {
			mocks.controller.current = this
		}

		public readonly subscribe = (listener: () => void): (() => void) => {
			this.listeners.add(listener)

			return () => this.listeners.delete(listener)
		}

		public readonly getSnapshot = (): PlayerSnapshot => this.snapshot

		public set(patch: Partial<PlayerSnapshot>): void {
			this.snapshot = { ...this.snapshot, ...patch }

			for (const listener of this.listeners) {
				listener()
			}
		}

		public attach(video: HTMLVideoElement | null): void {
			this.video = video
		}

		public open(call: OpenCall): Promise<void> {
			this.opens.push(call)
			this.set({
				phase: mocks.openPhase.current as PlayerSnapshot["phase"],
				target: call.target as PlayerSnapshot["target"],
				...(this.keepsProbe ? { audioIndex: -1 } : { probe: null }),
				epoch: this.snapshot.epoch + 1
			})

			return Promise.resolve()
		}

		public play(): void {
			this.plays += 1
			void this.video?.play()
		}

		public replay(): void {
			this.replays += 1
		}

		public setOnEnded(listener: (() => void) | null): void {
			this.ended = listener
		}

		public readonly setSubtitleKind = mocks.setSubtitleKind
		public readonly resetAutoRetries = (): undefined => undefined
		public readonly finish = (): undefined => undefined
		public readonly dispose = (): undefined => undefined

		public autoRetryDelay(): null {
			return null
		}

		public embeddedCues(): null {
			return null
		}
	}

	return { PlayerController }
})

import { WatchScreen, type WatchSearch } from "@/features/videos/components/player/watchScreen"
import { VIDEO_CATALOG_KEY_PREFIX, VIDEO_TITLE_DETAIL_KEY_PREFIX, videoLibrary } from "@/features/videos/lib/index"
import { queryClient } from "@/queries/client"

const MISSING = "This video isn't in your library any more"

function part(stableUuid: string, subtitles: VideoPartView["subtitles"] = []): VideoPartView {
	return {
		file: { stableUuid, uuid: `${stableUuid}-u`, name: `${stableUuid}.mkv`, size: 1000 },
		container: "mkv",
		unsupported: false,
		height: 1080,
		subtitles,
		nfo: null,
		thumb: null,
		edl: null
	}
}

function title(id: string, kind: VideoTitleView["kind"], primary: string): VideoTitleView {
	return {
		id,
		kind,
		title: "Show",
		sortName: "show",
		year: 0,
		mergeKey: "",
		roots: [],
		dateAdded: 0,
		poster: null,
		backdrop: null,
		logo: null,
		primary: { stableUuid: primary, uuid: `${primary}-u`, name: "", size: 1000 },
		container: "mkv",
		height: 1080,
		unsupported: false,
		disc: false,
		versionCount: 1,
		extraCount: 0,
		seasonCount: 1,
		episodeCount: 4
	}
}

function movie(id: string, versions: VideoVersionView[], primary: string): VideoTitleDetail {
	return { kind: "movie", title: title(id, "movie", primary), versions, extras: [], nfo: null }
}

// `files` names an episode's file where it isn't "e" and its number.
function series(numbers: number[], files: Record<number, string> = {}): Extract<VideoTitleDetail, { kind: "series" }> {
	const episodes: VideoEpisodeView[] = numbers.map(number => ({
		season: 1,
		episode: number,
		episodeEnd: number,
		date: 0,
		title: `Episode ${String(number)}`,
		dateAdded: 0,
		versions: [{ label: "", parts: [part(files[number] ?? `e${String(number)}`)] }]
	}))

	return {
		kind: "series",
		title: title("show", "series", "e1"),
		seasons: [{ number: 1, dirUuid: "s1", poster: null, backdrop: null, nfo: null, episodes }],
		extras: [],
		nfo: null
	}
}

function probe(audioLang: string): VideoProbe {
	return {
		v: 1,
		container: "mkv",
		durationSec: 60,
		index: "cues",
		video: null,
		audio: [
			{
				id: 2,
				codec: "aac",
				codecString: "mp4a.40.2",
				ch: 2,
				rate: 48000,
				lang: audioLang,
				name: null,
				def: true,
				forced: false,
				commentary: false
			}
		],
		subs: [],
		chapters: [],
		cover: null,
		coverLand: null,
		partial: false
	}
}

function screenFor(titleId: string, search: WatchSearch) {
	return createElement(QueryClientProvider, { client: queryClient }, createElement(WatchScreen, { titleId, search }))
}

function controller(): FakeController {
	return mocks.controller.current as FakeController
}

function subtitleKinds(): string[] {
	return mocks.setSubtitleKind.mock.calls.map(([kind]) => kind)
}

function opened(): string[] {
	return controller().opens.map(call => call.target.key)
}

function video(): HTMLVideoElement {
	const element = document.querySelector("video")

	if (element === null) {
		throw new Error("no video element")
	}

	return element
}

function stage(): HTMLElement {
	const element = video().closest<HTMLElement>("[tabindex='-1']")

	if (element === null) {
		throw new Error("no stage")
	}

	return element
}

// A key with focus on the stage: after a click on the picture beside a card.
function pressOnStage(key: string): void {
	stage().focus()
	fireEvent.keyDown(stage(), withCode({ key }))
}

function setLibrary(id: string, detail: VideoTitleDetail | null): void {
	if (detail === null) {
		mocks.titles.delete(id)
		mocks.details.delete(id)
	} else {
		mocks.titles.set(id, detail.title)
		mocks.details.set(id, detail)
	}
}

// As the library does after a change.
async function changeLibrary(id: string, detail: VideoTitleDetail | null): Promise<void> {
	setLibrary(id, detail)

	await act(async () => {
		await queryClient.invalidateQueries({ queryKey: VIDEO_CATALOG_KEY_PREFIX })
		await queryClient.invalidateQueries({ queryKey: VIDEO_TITLE_DETAIL_KEY_PREFIX })
	})

	// The query client hands results to the screen on a later task, and a title that is back asks for its detail then.
	for (let round = 0; round < 3; round++) {
		await act(() => new Promise<void>(resolve => setTimeout(resolve, 0)))
	}
}

async function openScreen(titleId: string, search: WatchSearch) {
	const view = render(screenFor(titleId, search))

	await waitFor(() => {
		expect(controller().opens).toHaveLength(1)
	})

	return view
}

async function endItem(): Promise<void> {
	await act(async () => {
		controller().ended?.()
		await Promise.resolve()
	})
}

// The element starts by itself: a media key, Picture in Picture, the bar's Play.
function startElement(): void {
	act(() => {
		void video().play()
	})
}

const paused = new WeakMap<HTMLMediaElement, boolean>()

beforeEach(() => {
	mocks.titles.clear()
	mocks.details.clear()
	mocks.navigate.mockClear()
	mocks.readSubtitle.mockClear()
	mocks.setSubtitleKind.mockClear()
	mocks.readEncoding.mockReset()
	mocks.readEncoding.mockImplementation(() => Promise.resolve(null))
	mocks.openPhase.current = "ready"
	queryClient.clear()
	vi.spyOn(navigator, "languages", "get").mockReturnValue(["en-US"])
	vi.spyOn(videoLibrary, "nextMovie").mockResolvedValue(null)
	vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockImplementation(function (this: HTMLMediaElement) {
		return paused.get(this) ?? true
	})
	vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
		paused.set(this, false)
		this.dispatchEvent(new Event("play"))

		return Promise.resolve()
	})
	vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
		paused.set(this, true)
		this.dispatchEvent(new Event("pause"))
	})
})

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
})

describe("WatchScreen while the library changes", () => {
	it("keeps playing a movie whose title takes another id", async () => {
		setLibrary("hd", movie("hd", [{ label: "", parts: [part("hd")] }], "hd"))
		await openScreen("hd", { file: "hd" })
		await changeLibrary("hd", null)

		expect(screen.queryByText(MISSING)).toBeNull()
		expect(screen.getByRole("group", { name: "Video controls" })).toBeTruthy()
		expect(opened()).toEqual(["hd"])
	})

	it.each(["loading", "ready", "failed"])("keeps the episode that left the library open while %s, without a jump", async phase => {
		mocks.openPhase.current = phase
		setLibrary("show", series([1, 2, 3]))
		await openScreen("show", { file: "e2" })
		await changeLibrary("show", series([1, 3]))

		expect(opened()).toEqual(["e2"])
		expect(screen.queryByText(MISSING)).toBeNull()
		expect(screen.queryByRole("button", { name: "Next episode" })).toBeNull()
	})

	it("keeps the version it opened when a route without a file gets another first choice", async () => {
		const hd = { label: "1080p", parts: [part("hd")] }

		setLibrary("dir", movie("dir", [hd], "hd"))
		await openScreen("dir", {})
		await changeLibrary("dir", movie("dir", [{ label: "2160p", parts: [part("uhd")] }, hd], "uhd"))

		expect(opened()).toEqual(["hd"])
	})

	it("says a file is gone once the controller finds it missing, and opens nothing else", async () => {
		setLibrary("show", series([1, 2, 3]))
		await openScreen("show", { file: "e2" })
		await changeLibrary("show", series([1, 3]))
		act(() => {
			controller().set({ phase: "missing" })
		})

		expect(screen.getByText(MISSING)).toBeTruthy()
		expect(opened()).toEqual(["e2"])
	})

	it("lets go of the open item on a navigation", async () => {
		setLibrary("show", series([1, 2, 3]))

		const view = await openScreen("show", { file: "e2" })

		await changeLibrary("show", series([1, 3]))
		view.rerender(screenFor("show", { file: "e3" }))

		await waitFor(() => {
			expect(opened()).toEqual(["e2", "e3"])
		})

		view.rerender(screenFor("elsewhere", {}))

		expect(await screen.findByText(MISSING)).toBeTruthy()
		expect(opened()).toEqual(["e2", "e3"])
	})

	// A page reloaded right after an upload starts from a stored library that lacks the file.
	it("moves to the file the route names once the library has it", async () => {
		setLibrary("show", series([1, 2]))
		await openScreen("show", { file: "e3" })
		await changeLibrary("show", series([1, 2, 3]))

		expect(opened()).toEqual(["e1", "e3"])
	})

	const version = (stableUuid: string): VideoVersionView => ({ label: "", parts: [part(stableUuid)] })

	it.each(["missing", "probeFailed", "failed", "unsupported"])(
		"opens the version that replaced one whose first open ended %s, and keeps that one",
		async phase => {
			mocks.openPhase.current = phase
			setLibrary("dir", movie("dir", [version("old")], "old"))
			await openScreen("dir", { file: "old" })
			mocks.openPhase.current = "ready"
			await changeLibrary("dir", movie("dir", [version("new")], "new"))

			expect(opened()).toEqual(["old", "new"])
			expect(screen.queryByText(MISSING)).toBeNull()

			await changeLibrary("dir", movie("dir", [version("newer")], "newer"))
			expect(opened()).toEqual(["old", "new"])
		}
	)

	it("opens the replacement when the first open fails only after the library changed", async () => {
		mocks.openPhase.current = "loading"
		setLibrary("dir", movie("dir", [version("old")], "old"))
		await openScreen("dir", { file: "old" })
		await changeLibrary("dir", movie("dir", [version("new")], "new"))
		expect(opened()).toEqual(["old"])

		act(() => {
			controller().set({ phase: "missing" })
		})
		expect(opened()).toEqual(["old", "new"])
	})

	it("opens the same episode's new file in place of one that would not open", async () => {
		mocks.openPhase.current = "failed"
		setLibrary("show", series([1, 2, 3]))
		await openScreen("show", { file: "e2" })
		await changeLibrary("show", series([1, 2, 3], { 2: "e2-new" }))

		expect(opened()).toEqual(["e2", "e2-new"])
	})

	it("stays on a movie that failed after it played, and on one still in the library", async () => {
		setLibrary("dir", movie("dir", [version("old")], "old"))
		await openScreen("dir", {})
		await changeLibrary("dir", movie("dir", [version("better"), version("old")], "better"))
		act(() => {
			controller().set({ phase: "failed" })
		})
		await changeLibrary("dir", movie("dir", [version("better")], "better"))

		expect(opened()).toEqual(["old"])
	})

	it("stays on a movie that would not open while its file is still there", async () => {
		mocks.openPhase.current = "failed"
		setLibrary("dir", movie("dir", [version("old")], "old"))
		await openScreen("dir", {})
		await changeLibrary("dir", movie("dir", [version("better"), version("old")], "better"))

		expect(opened()).toEqual(["old"])
	})

	it("opens a missing file again once it is back, not over and over", async () => {
		mocks.openPhase.current = "missing"

		const detail = movie("hd", [version("hd")], "hd")

		setLibrary("hd", detail)
		await openScreen("hd", { file: "hd" })
		expect(opened()).toEqual(["hd"])

		await changeLibrary("hd", null)
		expect(opened()).toEqual(["hd"])

		// Still not found.
		await changeLibrary("hd", detail)
		expect(opened()).toEqual(["hd", "hd"])

		await changeLibrary("hd", null)
		mocks.openPhase.current = "ready"
		await changeLibrary("hd", detail)

		expect(opened()).toEqual(["hd", "hd", "hd"])
		expect(screen.queryByText(MISSING)).toBeNull()
	})

	it("says so when the title was never there", async () => {
		render(screenFor("gone", {}))

		expect(await screen.findByText(MISSING)).toBeTruthy()
		expect(opened()).toEqual([])
	})

	it("still offers the next episode after one that left the library", async () => {
		setLibrary("show", series([1, 2, 3, 4]))
		await openScreen("show", { file: "e2" })
		await changeLibrary("show", series([1, 3, 4]))
		await endItem()

		expect(screen.getByRole("button", { name: /^Next: .*Episode 3/ })).toBeTruthy()
	})

	it("opens the episodes panel on the season of an episode that left the library", async () => {
		const seasons = (second: number[]): VideoTitleDetail => {
			const first = series([1, 2])
			const files = Object.fromEntries(second.map(number => [number, `s2e${String(number)}`]))

			return {
				...first,
				seasons: [
					...first.seasons,
					...series(second, files).seasons.map(season => ({
						...season,
						number: 2,
						dirUuid: "s2",
						episodes: season.episodes.map(episode => ({ ...episode, season: 2 }))
					}))
				]
			}
		}

		setLibrary("show", seasons([1, 2]))
		await openScreen("show", { file: "s2e2" })
		await changeLibrary("show", seasons([1]))
		fireEvent.click(screen.getByRole("button", { name: "Episodes" }))

		expect(opened()).toEqual(["s2e2"])
		expect(screen.getByRole("button", { name: "Season 2" }).getAttribute("aria-pressed")).toBe("true")
	})

	it("finishes a movie whose title is gone", async () => {
		setLibrary("hd", movie("hd", [{ label: "", parts: [part("hd")] }], "hd"))
		await openScreen("hd", { file: "hd" })
		await changeLibrary("hd", null)
		await endItem()

		expect(screen.getByRole("dialog", { name: "Finished Show" })).toBeTruthy()
	})
})

describe("WatchScreen's centre cards", () => {
	const asked = () => screen.queryByRole("dialog", { name: /still watching/ })
	const finished = () => screen.queryByRole("dialog", { name: /^Finished/ })

	// Three untouched autoplays, then the question over the fourth.
	async function askStillWatching() {
		setLibrary("show", series([1, 2, 3, 4, 5]))

		const view = await openScreen("show", { file: "e1" })

		for (const key of ["e2", "e3", "e4", "e5"]) {
			await endItem()
			expect(mocks.navigate).toHaveBeenLastCalledWith(expect.objectContaining({ search: { file: key } }))

			if (asked() !== null) {
				return { view, key }
			}

			view.rerender(screenFor("show", { file: key }))
		}

		throw new Error("never asked")
	}

	it.each([" ", "k", "Enter"])("continues on %j pressed outside the still-watching card", async key => {
		const { view, key: file } = await askStillWatching()

		view.rerender(screenFor("show", { file }))
		expect(asked()).not.toBeNull()
		pressOnStage(key)

		expect(asked()).toBeNull()
		expect(controller().plays).toBe(1)
		expect(video().paused).toBe(false)
	})

	it("closes the still-watching card when the new item starts another way, not for the one before", async () => {
		const { view, key: file } = await askStillWatching()

		// The item that just ended is still the controller's.
		startElement()
		expect(asked()).not.toBeNull()

		mocks.openPhase.current = "loading"
		view.rerender(screenFor("show", { file }))
		startElement()
		expect(asked()).not.toBeNull()

		act(() => {
			controller().set({ phase: "ready" })
		})
		act(() => {
			video().dispatchEvent(new Event("playing"))
		})
		expect(asked()).toBeNull()
	})

	it("keeps asking over the file that replaced the one it asked about, opened paused too", async () => {
		const { view, key: file } = await askStillWatching()

		mocks.openPhase.current = "failed"
		view.rerender(screenFor("show", { file }))
		expect(controller().opens.at(-1)).toMatchObject({ target: { key: file }, autoplay: false })

		mocks.openPhase.current = "ready"
		await changeLibrary("show", series([1, 2, 3, 4, 5], { [Number(file.slice(1))]: "new" }))
		expect(controller().opens.at(-1)).toMatchObject({ target: { key: "new" }, autoplay: false })
		expect(asked()).not.toBeNull()

		startElement()
		expect(asked()).toBeNull()
	})

	it("closes the finished card when the item plays again, where it plays from", async () => {
		vi.spyOn(videoLibrary, "nextMovie").mockResolvedValue({ id: "other", title: "Other" })
		setLibrary("hd", movie("hd", [{ label: "", parts: [part("hd")] }], "hd"))
		await openScreen("hd", { file: "hd" })
		await endItem()
		expect(finished()).not.toBeNull()

		startElement()

		expect(finished()).toBeNull()
		expect(controller().replays).toBe(0)
		expect(opened()).toEqual(["hd"])
		expect(mocks.navigate).not.toHaveBeenCalled()
	})

	it("replays an item of several parts from its first one", async () => {
		setLibrary("cd1", movie("cd1", [{ label: "", parts: [part("cd1"), part("cd2")] }], "cd1"))
		await openScreen("cd1", { file: "cd1" })
		await endItem()
		startElement()

		expect(finished()).toBeNull()
		expect(controller().replays).toBe(1)
	})

	it("plays an item of several parts on from where it was seeked back to", async () => {
		setLibrary("cd1", movie("cd1", [{ label: "", parts: [part("cd1"), part("cd2")] }], "cd1"))
		await openScreen("cd1", { file: "cd1" })
		await endItem()
		video().currentTime = 3000
		startElement()

		expect(finished()).toBeNull()
		expect(controller().replays).toBe(0)
	})

	it("presses the finished card's primary button on Space: next, else play again", async () => {
		vi.spyOn(videoLibrary, "nextMovie").mockResolvedValueOnce({ id: "other", title: "Other" })
		setLibrary("hd", movie("hd", [{ label: "", parts: [part("hd")] }], "hd"))
		await openScreen("hd", { file: "hd" })
		await endItem()
		pressOnStage(" ")

		expect(finished()).toBeNull()
		expect(mocks.navigate).toHaveBeenCalledWith(expect.objectContaining({ params: { uuid: "other" } }))
		expect(video().paused).toBe(true)

		await endItem()
		pressOnStage(" ")

		expect(finished()).toBeNull()
		expect(controller().opens.at(-1)).toMatchObject({ target: { key: "hd" }, start: "start", autoplay: true })
	})

	it("shows no finished card over a picture that plays again already", async () => {
		const answer: { send: () => void } = { send: () => undefined }

		vi.spyOn(videoLibrary, "nextMovie").mockReturnValue(
			new Promise(resolve => {
				answer.send = () => {
					resolve(null)
				}
			})
		)
		setLibrary("hd", movie("hd", [{ label: "", parts: [part("hd")] }], "hd"))
		await openScreen("hd", { file: "hd" })
		await endItem()
		startElement()

		await act(async () => {
			answer.send()
			await Promise.resolve()
		})

		expect(finished()).toBeNull()
	})
})

describe("WatchScreen's subtitles", () => {
	const SIDECAR: VideoPartView["subtitles"] = [
		{
			file: { stableUuid: "en", uuid: "en-u", name: "hd.en.srt", size: 100 },
			format: "srt",
			language: "en",
			forced: false,
			sdh: false,
			isDefault: false,
			title: ""
		}
	]

	async function openWithSidecar(search: WatchSearch = { file: "hd" }) {
		setLibrary("hd", movie("hd", [{ label: "", parts: [part("hd", SIDECAR)] }], "hd"))
		await openScreen("hd", search)
		await act(() => Promise.resolve())
	}

	it("reads no sidecar before the audio language is known, nor one Smart then leaves off", async () => {
		await openWithSidecar()
		expect(screen.queryByText("Loading subtitles…")).toBeNull()
		await act(async () => {
			controller().set({ probe: probe("eng") })
			await Promise.resolve()
		})

		expect(mocks.readSubtitle).not.toHaveBeenCalled()

		// C still turns it on.
		await act(async () => {
			pressOnStage("c")
			await Promise.resolve()
		})

		expect(mocks.readSubtitle.mock.calls.map(([track]) => track.id)).toEqual(["s:en"])
	})

	it("reads the sidecar once the audio turns out foreign", async () => {
		await openWithSidecar()
		await act(async () => {
			controller().set({ probe: probe("jpn") })
			await Promise.resolve()
		})

		expect(mocks.readSubtitle).toHaveBeenCalledTimes(1)
	})

	it.each([
		["eng", 0],
		["jpn", 1]
	])("keeps to the %s audio while the item opens again", async (lang, reads) => {
		vi.spyOn(videoLibrary, "nextMovie").mockResolvedValue(null)
		await openWithSidecar()
		await act(async () => {
			controller().set({ probe: probe(lang), audioIndex: 0 })
			await Promise.resolve()
		})
		expect(mocks.readSubtitle).toHaveBeenCalledTimes(reads)
		expect(subtitleKinds().at(-1)).toBe(reads === 0 ? "none" : "sidecar")

		const before = subtitleKinds().length

		controller().keepsProbe = true
		mocks.openPhase.current = "loading"
		await endItem()
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Play again" }))
			await Promise.resolve()
		})

		expect(controller().getSnapshot()).toMatchObject({ phase: "loading", audioIndex: -1 })
		expect(mocks.readSubtitle).toHaveBeenCalledTimes(reads)
		// Neither turned on nor off meanwhile.
		expect(subtitleKinds()).toHaveLength(before)
	})

	it("reads the sidecar picked on the detail page at once", async () => {
		await openWithSidecar({ file: "hd", sub: "s:en" })

		expect(mocks.readSubtitle).toHaveBeenCalledTimes(1)
	})

	it("reads no file turned off while its encoding was looked up", async () => {
		const lookup: { send: () => void } = { send: () => undefined }

		mocks.readEncoding.mockReturnValue(
			new Promise(resolve => {
				lookup.send = () => {
					resolve(null)
				}
			})
		)
		await openWithSidecar({ file: "hd", sub: "s:en" })
		pressOnStage("c")
		await act(async () => {
			lookup.send()
			await Promise.resolve()
		})

		expect(mocks.readSubtitle).not.toHaveBeenCalled()
	})
})
