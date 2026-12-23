import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

// ─── Module boundary mocks ───────────────────────────────────────────────────

vi.mock("expo-video", () => ({
	createVideoPlayer: vi.fn(() => {
		const listeners = new Map<string, (payload: unknown) => void>()

		return {
			loop: true,
			staysActiveInBackground: true,
			status: "readyToPlay",
			currentTime: 0,
			listeners,
			replaceAsync: vi.fn(async () => {}),
			play: vi.fn(),
			pause: vi.fn(),
			release: vi.fn(),
			addListener: vi.fn((event: string, listener: (payload: unknown) => void) => {
				listeners.set(event, listener)
			})
		}
	})
}))

// ─── Actual import ───────────────────────────────────────────────────────────

import { createVideoPlayer } from "expo-video"
import { GalleryVideoPlayers, MAX_GALLERY_VIDEO_PLAYERS } from "@/components/drivePreview/galleryVideoPlayers"
import fileKindVerdicts from "@/lib/fileKindVerdicts"

type MockPlayer = {
	listeners: Map<string, (payload: unknown) => void>
	addListener: ReturnType<typeof vi.fn>
	status: string
	currentTime: number
	replaceAsync: ReturnType<typeof vi.fn>
	loop: boolean
	staysActiveInBackground: boolean
	play: ReturnType<typeof vi.fn>
	pause: ReturnType<typeof vi.fn>
	release: ReturnType<typeof vi.fn>
}

function createdPlayers(): MockPlayer[] {
	return vi.mocked(createVideoPlayer).mock.results.map(result => result.value as MockPlayer)
}

describe("galleryVideoPlayers", () => {
	let manager: GalleryVideoPlayers

	beforeEach(() => {
		vi.clearAllMocks()

		manager = new GalleryVideoPlayers()
	})

	it("creates a configured, autoplaying player once per key", () => {
		const player = manager.acquire({
			key: "a",
			fileUrl: "http://localhost/a.mp4"
		}) as unknown as MockPlayer

		expect(createVideoPlayer).toHaveBeenCalledTimes(1)
		expect(createVideoPlayer).toHaveBeenCalledWith("http://localhost/a.mp4", {
			videoChangeFrameRateStrategy: "off"
		})
		expect(player.loop).toBe(false)
		expect(player.staysActiveInBackground).toBe(false)
		expect(player.play).toHaveBeenCalledTimes(1)
	})

	it("keeps what a drive file's load found about its kind, and listens for nothing without one", () => {
		const voice = manager.acquire({
			key: "voice",
			fileUrl: "http://localhost/voice.mp4",
			file: { uuid: "voice-uuid", name: "voice.mp4", mime: null, size: 10 }
		}) as unknown as MockPlayer

		voice.listeners.get("sourceLoad")?.({ availableVideoTracks: [], availableAudioTracks: [{}], duration: 60 })

		expect(fileKindVerdicts.get("voice-uuid")).toBe("audio")

		const failed = manager.acquire({
			key: "failed",
			fileUrl: "http://localhost/failed.mp4",
			file: { uuid: "failed-uuid", name: "failed.mp4", mime: null, size: 10 }
		}) as unknown as MockPlayer

		failed.status = "error"
		failed.listeners.get("sourceLoad")?.({ availableVideoTracks: [], availableAudioTracks: [{}], duration: 60 })

		expect(fileKindVerdicts.get("failed-uuid")).toBeUndefined()

		const external = manager.acquire({ key: "external", fileUrl: "http://localhost/x.mp4" }) as unknown as MockPlayer

		expect(external.addListener).not.toHaveBeenCalled()
	})

	it("returns the SAME player on re-acquire without recreating or replaying", () => {
		const first = manager.acquire({
			key: "a",
			fileUrl: "http://localhost/a.mp4"
		})
		const second = manager.acquire({
			key: "a",
			fileUrl: "http://localhost/a.mp4"
		})

		expect(second).toBe(first)
		expect(createVideoPlayer).toHaveBeenCalledTimes(1)
		expect((first as unknown as MockPlayer).play).toHaveBeenCalledTimes(1)
	})

	it("pauseAllExcept pauses every player but the given key", () => {
		manager.acquire({
			key: "a",
			fileUrl: "http://localhost/a.mp4"
		})
		manager.acquire({
			key: "b",
			fileUrl: "http://localhost/b.mp4"
		})
		manager.acquire({
			key: "c",
			fileUrl: "http://localhost/c.mp4"
		})

		manager.pauseAllExcept("b")

		const [a, b, c] = createdPlayers()

		expect(a?.pause).toHaveBeenCalledTimes(1)
		expect(b?.pause).not.toHaveBeenCalled()
		expect(c?.pause).toHaveBeenCalledTimes(1)
	})

	it("pauseAllExcept(null) pauses everything", () => {
		manager.acquire({
			key: "a",
			fileUrl: "http://localhost/a.mp4"
		})
		manager.acquire({
			key: "b",
			fileUrl: "http://localhost/b.mp4"
		})

		manager.pauseAllExcept(null)

		for (const player of createdPlayers()) {
			expect(player.pause).toHaveBeenCalledTimes(1)
		}
	})

	it("releaseAll releases every player and clears the cache", () => {
		const first = manager.acquire({
			key: "a",
			fileUrl: "http://localhost/a.mp4"
		}) as unknown as MockPlayer

		manager.releaseAll()

		expect(first.release).toHaveBeenCalledTimes(1)

		const recreated = manager.acquire({
			key: "a",
			fileUrl: "http://localhost/a.mp4"
		})

		expect(recreated).not.toBe(first)
		expect(createVideoPlayer).toHaveBeenCalledTimes(2)
	})

	it("releaseAll PAUSES before releasing — release() alone leaves iOS AVPlayer audio playing", () => {
		const player = manager.acquire({
			key: "a",
			fileUrl: "http://localhost/a.mp4"
		}) as unknown as MockPlayer

		manager.releaseAll()

		expect(player.pause).toHaveBeenCalledTimes(1)
		expect(player.release).toHaveBeenCalledTimes(1)
		// The pause must land before the release: on iOS the AVPlayer keeps playing until the
		// wrapper deallocs (deferred by lingering native holders), so pausing first is what
		// actually silences it (regression guard for the dismiss-keeps-playing bug).
		const pauseOrder = player.pause.mock.invocationCallOrder[0] ?? Infinity
		const releaseOrder = player.release.mock.invocationCallOrder[0] ?? -Infinity

		expect(pauseOrder).toBeLessThan(releaseOrder)
	})

	it("LRU eviction also pauses before releasing the evicted player", () => {
		for (let i = 0; i < MAX_GALLERY_VIDEO_PLAYERS + 1; i++) {
			manager.acquire({
				key: `key-${i}`,
				fileUrl: `http://localhost/${i}.mp4`
			})
		}

		const evicted = createdPlayers()[0]

		expect(evicted?.pause).toHaveBeenCalledTimes(1)
		expect(evicted?.release).toHaveBeenCalledTimes(1)
	})

	it("evicts and releases the least-recently-used player beyond the cap", () => {
		for (let i = 0; i < MAX_GALLERY_VIDEO_PLAYERS + 1; i++) {
			manager.acquire({
				key: `key-${i}`,
				fileUrl: `http://localhost/${i}.mp4`
			})
		}

		const players = createdPlayers()

		expect(players[0]?.release).toHaveBeenCalledTimes(1)

		for (const player of players.slice(1)) {
			expect(player.release).not.toHaveBeenCalled()
		}

		// The evicted key starts over with a fresh player.
		manager.acquire({
			key: "key-0",
			fileUrl: "http://localhost/0.mp4"
		})

		expect(createVideoPlayer).toHaveBeenCalledTimes(MAX_GALLERY_VIDEO_PLAYERS + 2)
	})

	it("re-acquiring bumps recency so the active player is never evicted", () => {
		for (let i = 0; i < MAX_GALLERY_VIDEO_PLAYERS; i++) {
			manager.acquire({
				key: `key-${i}`,
				fileUrl: `http://localhost/${i}.mp4`
			})
		}

		// key-0 becomes most recent again (e.g. its cell re-rendered).
		manager.acquire({
			key: "key-0",
			fileUrl: "http://localhost/0.mp4"
		})

		manager.acquire({
			key: "key-new",
			fileUrl: "http://localhost/new.mp4"
		})

		const players = createdPlayers()

		expect(players[0]?.release).not.toHaveBeenCalled()
		expect(players[1]?.release).toHaveBeenCalledTimes(1)
	})

	it("survives players that throw on release (already released natively)", () => {
		manager.acquire({
			key: "a",
			fileUrl: "http://localhost/a.mp4"
		})

		const [a] = createdPlayers()

		a?.release.mockImplementation(() => {
			throw new Error("already released")
		})

		expect(() => manager.releaseAll()).not.toThrow()
	})
})

const OLD_URL = "http://127.0.0.1:18199/file?token=old"
const NEW_URL = "http://127.0.0.1:18199/file?token=new"

describe("galleryVideoPlayers — source refresh", () => {
	let manager: GalleryVideoPlayers
	// The tokens the running provider knows; null = nothing listens.
	let liveUrls: string[] | null
	const fetchMock = vi.fn(async (url: string) => {
		if (liveUrls === null) {
			throw new TypeError("Network request failed")
		}

		return { ok: liveUrls.includes(url) }
	})

	function acquire(fileUrl: string): MockPlayer {
		return manager.acquire({ key: "a", fileUrl }) as unknown as MockPlayer
	}

	beforeEach(() => {
		vi.clearAllMocks()
		vi.stubGlobal("fetch", fetchMock)

		liveUrls = [NEW_URL]
		manager = new GalleryVideoPlayers()
	})

	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("moves a stalled player off a dead provider URL and restores its position", async () => {
		const player = acquire(OLD_URL)

		// A dead token stalls the player: no error, not playing.
		player.status = "loading"
		player.currentTime = 42
		player.replaceAsync.mockImplementation(async () => {
			player.currentTime = 0
		})
		player.play.mockClear()

		await manager.refreshSource({ key: "a", fileUrl: NEW_URL })

		expect(player.replaceAsync).toHaveBeenCalledTimes(1)
		expect(player.replaceAsync).toHaveBeenCalledWith(NEW_URL)
		expect(player.currentTime).toBe(42)
		// Playing or paused carries over natively; a paused video must not start.
		expect(player.play).not.toHaveBeenCalled()
		expect(player.pause).not.toHaveBeenCalled()
		expect(acquire(NEW_URL)).toBe(player)
	})

	it("does nothing for the URL the player holds, without a probe", async () => {
		const player = acquire(OLD_URL)

		await manager.refreshSource({ key: "a", fileUrl: OLD_URL })

		expect(fetchMock).not.toHaveBeenCalled()
		expect(player.replaceAsync).not.toHaveBeenCalled()

		await manager.refreshSource({ key: "a", fileUrl: NEW_URL })
		await manager.refreshSource({ key: "a", fileUrl: NEW_URL })

		expect(player.replaceAsync).toHaveBeenCalledTimes(1)
	})

	it("keeps a provider URL that still works", async () => {
		liveUrls = [OLD_URL, NEW_URL]

		const player = acquire(OLD_URL)

		await manager.refreshSource({ key: "a", fileUrl: "file:///offline/a.mp4" })

		expect(fetchMock).toHaveBeenCalledWith(OLD_URL, expect.objectContaining({ method: "HEAD" }))
		expect(player.replaceAsync).not.toHaveBeenCalled()
	})

	it("moves off a dead provider URL to a local copy", async () => {
		liveUrls = null

		const player = acquire(OLD_URL)

		await manager.refreshSource({ key: "a", fileUrl: "file:///offline/a.mp4" })

		expect(player.replaceAsync).toHaveBeenCalledWith("file:///offline/a.mp4")
	})

	it.each(["file:///cache/a.mp4", "https://example.com/a.mp4", "http://localhost/a.mp4"])("never replaces the source %s", async url => {
		const player = acquire(url)

		await manager.refreshSource({ key: "a", fileUrl: NEW_URL })

		expect(fetchMock).not.toHaveBeenCalled()
		expect(player.replaceAsync).not.toHaveBeenCalled()
	})

	it("leaves a player released while the URL was probed alone", async () => {
		const player = acquire(OLD_URL)
		const refresh = manager.refreshSource({ key: "a", fileUrl: NEW_URL })

		manager.releaseAll()

		await refresh

		expect(player.replaceAsync).not.toHaveBeenCalled()
	})

	it("loads only the newest URL when a second one arrives during the probe", async () => {
		const player = acquire(OLD_URL)

		await Promise.all([
			manager.refreshSource({ key: "a", fileUrl: "http://127.0.0.1:18199/file?token=between" }),
			manager.refreshSource({ key: "a", fileUrl: NEW_URL })
		])

		expect(player.replaceAsync.mock.calls).toEqual([[NEW_URL]])
	})

	it("carries the position through a swap that is itself superseded before it loaded", async () => {
		const between = "http://127.0.0.1:18199/file?token=between"
		const player = acquire(OLD_URL)
		let finishFirst: () => void = () => {}

		player.currentTime = 42
		player.replaceAsync.mockImplementation(url => {
			player.currentTime = 0
			player.status = "loading"

			return url === between ? new Promise<void>(resolve => (finishFirst = resolve)) : Promise.resolve()
		})

		const first = manager.refreshSource({ key: "a", fileUrl: between })

		await vi.waitFor(() => expect(player.replaceAsync).toHaveBeenCalledWith(between))
		await manager.refreshSource({ key: "a", fileUrl: NEW_URL })

		expect(player.currentTime).toBe(42)

		player.currentTime = 50
		finishFirst()

		await first

		expect(player.currentTime).toBe(50)
	})

	it("keeps a loaded player at the start when it was rewound after an earlier swap", async () => {
		const player = acquire("http://127.0.0.1:18199/file?token=older")

		player.currentTime = 42

		await manager.refreshSource({ key: "a", fileUrl: OLD_URL })

		player.currentTime = 0

		await manager.refreshSource({ key: "a", fileUrl: NEW_URL })

		expect(player.replaceAsync).toHaveBeenCalledTimes(2)
		expect(player.currentTime).toBe(0)
	})

	it("reload plays the current source again from where it failed", async () => {
		const player = acquire(NEW_URL)

		player.status = "error"
		player.currentTime = 7
		player.replaceAsync.mockImplementation(async () => {
			player.currentTime = 0
		})
		player.play.mockClear()

		await manager.reload("a", Promise.resolve())

		expect(player.play).toHaveBeenCalledTimes(1)
		expect(player.replaceAsync).toHaveBeenCalledWith(NEW_URL)
		expect(player.currentTime).toBe(7)
	})
})

describe("galleryVideoPlayers — holdWhile", () => {
	let manager: GalleryVideoPlayers
	let player: MockPlayer
	let finish: () => void
	let hold: Promise<void>

	beforeEach(() => {
		vi.clearAllMocks()

		manager = new GalleryVideoPlayers()
		player = manager.acquire({ key: "a", fileUrl: NEW_URL }) as unknown as MockPlayer
		player.play.mockClear()

		hold = manager.holdWhile("a", new Promise<void>(resolve => (finish = resolve)))
	})

	it("pauses the player and plays it on once the work is done", async () => {
		expect(player.pause).toHaveBeenCalledTimes(1)
		expect(player.play).not.toHaveBeenCalled()

		finish()

		await hold

		expect(player.play).toHaveBeenCalledTimes(1)
	})

	it.each([
		["the pager settled on another page", () => manager.pauseAllExcept("b")],
		["the gallery closed", () => manager.releaseAll()]
	])("does not play when %s meanwhile", async (_, leave) => {
		leave()
		finish()

		await hold

		expect(player.play).not.toHaveBeenCalled()
	})
})
