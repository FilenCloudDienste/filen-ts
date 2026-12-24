import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest"
import type {
	RemuxAudioStart,
	RemuxAudioStartParams,
	RemuxEvent,
	RemuxMediaInfo,
	RemuxSeekParams,
	RemuxSeekResult
} from "@/lib/media/remuxTypes"
import type { MseFailure, RemuxSessionOptions } from "@/lib/media/mseController"

// The MediaSource session against fake media elements, MediaSources and SourceBuffers that update on the
// next task, as browsers do.

type EventSink = (event: RemuxEvent) => Promise<void>

const worker = vi.hoisted(() => ({
	dead: null as unknown as PromiseWithResolvers<never>,
	onEvent: null as EventSink | null,
	open: null as unknown as Mock<(params: unknown, onEvent: EventSink) => Promise<{ id: number; info: RemuxMediaInfo }>>,
	seek: null as unknown as Mock<(id: number, params: RemuxSeekParams) => Promise<RemuxSeekResult>>,
	switchAudio: null as unknown as Mock<(id: number, params: RemuxAudioStartParams) => Promise<RemuxAudioStart>>
}))

vi.mock("@/lib/media/remuxClient", () => ({
	holdRemuxWorker: () =>
		Promise.resolve({
			remote: {
				open: (params: unknown, onEvent: EventSink) => worker.open(params, onEvent),
				seek: (id: number, params: RemuxSeekParams) => worker.seek(id, params),
				switchAudio: (id: number, params: RemuxAudioStartParams) => worker.switchAudio(id, params),
				canStartAt: () => Promise.resolve(true),
				stopAudio: () => Promise.resolve(),
				setHorizon: () => undefined,
				stats: () => null,
				close: () => Promise.resolve()
			},
			dead: worker.dead.promise,
			release: () => undefined
		})
}))

const { openRemuxSession } = await import("@/lib/media/mseController")
const { rangeReads } = await import("@/lib/media/rangeReads")

type Range = [number, number]

class FakeTimeRanges {
	private readonly ranges: Range[]

	public constructor(ranges: Range[]) {
		this.ranges = ranges.map(([start, end]) => [start, end])
	}

	public get length(): number {
		return this.ranges.length
	}

	public start(index: number): number {
		return this.ranges[index]?.[0] ?? 0
	}

	public end(index: number): number {
		return this.ranges[index]?.[1] ?? 0
	}
}

function nextTask(): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, 0))
}

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await nextTask()
	}
}

class FakeSourceBuffer extends EventTarget {
	public updating = false
	public ranges: Range[] = []
	public quotaOnce = false
	// Every append throws QuotaExceededError, as a full SourceBuffer does.
	public quotaAlways = false
	public appendAttempts = 0
	// A removal stays in progress until finishRemove().
	public holdRemoves = false
	public readonly removes: Range[] = []
	// How much later than its first picture a range is reported to start, as Firefox rounds it.
	public startLag = 0
	// The key pictures a removal's end moves on to; null for audio, where every packet is one.
	public keyTimes: number[] | null
	private removing: (() => void) | null = null
	private readonly parent: FakeMediaSource
	private readonly managed: boolean

	public constructor(parent: FakeMediaSource, managed: boolean, keyTimes: number[] | null) {
		super()
		this.parent = parent
		this.managed = managed
		this.keyTimes = keyTimes
	}

	public get buffered(): FakeTimeRanges {
		return new FakeTimeRanges(this.ranges.map(([start, end]) => [start + this.startLag, end]))
	}

	public appendBuffer(): void {
		this.appendAttempts++

		// A runaway retry loop never yields to the timers a test waits on: end it with a non-quota error.
		if (this.appendAttempts > 100) {
			throw new Error("append retried without end")
		}

		if (this.quotaAlways) {
			throw new DOMException("full", "QuotaExceededError")
		}

		if (this.quotaOnce) {
			this.quotaOnce = false

			throw new DOMException("full", "QuotaExceededError")
		}

		this.parent.reopen()
		this.updating = true
		setTimeout(() => {
			this.updating = false
			this.dispatchEvent(new Event("updateend"))
		}, 0)
	}

	public remove(start: number, removeEnd: number): void {
		this.removes.push([start, removeEnd])
		this.parent.reopen()
		this.updating = true

		const end = this.keyTimes === null ? removeEnd : (this.keyTimes.find(key => key >= removeEnd) ?? Number.POSITIVE_INFINITY)

		const done = () => {
			this.removing = null

			const removed: Range[] = []
			const kept: Range[] = []

			for (const [from, to] of this.ranges) {
				if (to <= start || from >= end) {
					kept.push([from, to])

					continue
				}

				removed.push([Math.max(from, start), Math.min(to, end)])

				if (from < start) {
					kept.push([from, start])
				}

				if (to > end) {
					kept.push([end, to])
				}
			}

			this.ranges = kept
			this.updating = false

			if (this.managed && removed.length > 0) {
				this.dispatchEvent(Object.assign(new Event("bufferedchange"), { removedRanges: new FakeTimeRanges(removed) }))
			}

			this.dispatchEvent(new Event("updateend"))
		}

		if (this.holdRemoves) {
			this.removing = done
		} else {
			setTimeout(done, 0)
		}
	}

	public finishRemove(): void {
		this.removing?.()
	}

	// As MSE specifies: only an open MediaSource's SourceBuffer can be aborted, and no range removal in progress.
	public abort(): void {
		if (this.parent.readyState !== "open") {
			throw new DOMException("the parent media source is not open", "InvalidStateError")
		}

		if (this.removing !== null) {
			throw new DOMException("removal in progress", "InvalidStateError")
		}

		this.updating = false
	}

	public changeType(): void {
		this.parent.reopen()
	}

	// The browser dropping media on its own.
	public evict(start: number, end: number): void {
		this.ranges = this.ranges.filter(([from, to]) => to <= start || from >= end)
		this.dispatchEvent(Object.assign(new Event("bufferedchange"), { removedRanges: new FakeTimeRanges([[start, end]]) }))
	}
}

const mediaSources = new Map<string, FakeMediaSource>()

class FakeMediaSource extends EventTarget {
	public static managed = false
	public readyState = "closed"
	public duration = Number.NaN
	public readonly buffers: FakeSourceBuffer[] = []

	public static isTypeSupported(): boolean {
		return true
	}

	public addSourceBuffer(mime: string): FakeSourceBuffer {
		const buffer = new FakeSourceBuffer(this, FakeMediaSource.managed, mime.startsWith("audio/") ? null : [])

		this.buffers.push(buffer)

		return buffer
	}

	public endOfStream(): void {
		this.readyState = "ended"
	}

	// An append, removal or type change on an ended MediaSource opens it again.
	public reopen(): void {
		if (this.readyState === "ended") {
			this.readyState = "open"
		}
	}
}

class FakeElement extends EventTarget {
	public readonly localName = "video"
	public readyState = 0
	public paused = true
	public seeking = false
	public ended = false
	public error = null
	public disableRemotePlayback = false
	private time = 0

	public get currentTime(): number {
		return this.time
	}

	public set currentTime(value: number) {
		this.time = value
		setTimeout(() => this.dispatchEvent(new Event("seeking")), 0)
	}

	public set src(url: string) {
		const mediaSource = mediaSources.get(url)

		this.readyState = 0

		if (mediaSource !== undefined) {
			setTimeout(() => {
				mediaSource.readyState = "open"
				mediaSource.dispatchEvent(new Event("sourceopen"))
			}, 0)
		}
	}

	// Playback moving on, without a seek.
	public advance(time: number): void {
		this.time = time
		this.dispatchEvent(new Event("timeupdate"))
	}

	public play(): Promise<void> {
		this.paused = false
		this.dispatchEvent(new Event("play"))
		this.dispatchEvent(new Event("playing"))

		return Promise.resolve()
	}

	public pause(): void {
		this.paused = true
		this.dispatchEvent(new Event("pause"))
	}

	public load(): void {
		this.dispatchEvent(new Event("emptied"))
	}

	public removeAttribute(): void {
		// Nothing to drop.
	}

	public loadMetadata(): void {
		this.readyState = 1
		this.dispatchEvent(new Event("loadedmetadata"))
	}

	public asElement(): HTMLMediaElement {
		return this as unknown as HTMLMediaElement
	}
}

const INFO: RemuxMediaInfo = {
	duration: 3600,
	bitrate: 4_000_000,
	index: null,
	seekScansFile: false,
	hasVideoTrack: true,
	video: { id: 1, codec: "avc1.640028", mime: 'video/mp4; codecs="avc1.640028"', width: 1920, height: 1080 },
	audio: [
		{ id: 2, codec: "aac", copyCodec: "mp4a.40.2", channels: 2, sampleRate: 48000, language: "en", name: null, isDefault: true },
		{ id: 3, codec: "aac", copyCodec: "mp4a.40.2", channels: 2, sampleRate: 48000, language: "de", name: null, isDefault: false }
	]
}
const AUDIO_MIME = 'audio/mp4; codecs="mp4a.40.2"'

function lastMediaSource(): FakeMediaSource {
	const all = [...mediaSources.values()]
	const last = all.at(-1)

	if (last === undefined) {
		throw new Error("no MediaSource")
	}

	return last
}

function buffersOf(mediaSource: FakeMediaSource): { video: FakeSourceBuffer; audio: FakeSourceBuffer } {
	const [video, audio] = mediaSource.buffers

	if (video === undefined || audio === undefined) {
		throw new Error("no SourceBuffers")
	}

	return { video, audio }
}

async function open(options: Partial<RemuxSessionOptions> = {}) {
	const failures: [MseFailure, string][] = []
	const element = new FakeElement()
	const session = await openRemuxSession({
		...(options.warmKey === undefined ? { port: new MessageChannel().port2 } : {}),
		size: 1_000_000_000,
		audio: { trackId: 2, mode: "copy" },
		onFailure: (reason, detail) => {
			failures.push([reason, detail])
		},
		...options
	})

	await session.attach(element.asElement())

	return { session, element, failures }
}

function segment(kind: "video" | "audio", generation: number, key: number | null = null): RemuxEvent {
	return {
		type: "segment",
		kind,
		generation,
		bytes: new Uint8Array(64),
		init: false,
		start: key === null ? null : { key, openGop: false }
	}
}

// Video fragments starting at `keys` arrive and are appended.
async function appendGops(video: FakeSourceBuffer, generation: number, keys: number[]): Promise<void> {
	video.keyTimes = keys

	for (const key of keys) {
		await worker.onEvent?.(segment("video", generation, key))
	}

	await settle()
}

beforeEach(() => {
	mediaSources.clear()
	FakeMediaSource.managed = false
	vi.stubGlobal("MediaSource", FakeMediaSource)
	vi.stubGlobal("TimeRanges", FakeTimeRanges)
	vi.stubGlobal("HTMLMediaElement", { HAVE_METADATA: 1 })
	vi.spyOn(URL, "createObjectURL").mockImplementation(object => {
		const url = `blob:fake/${String(mediaSources.size)}`

		mediaSources.set(url, object as unknown as FakeMediaSource)

		return url
	})
	vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
	worker.dead = Promise.withResolvers<never>()
	worker.onEvent = null
	worker.open = vi.fn((_params: unknown, onEvent: EventSink) => {
		worker.onEvent = onEvent

		return Promise.resolve({ id: 1, info: INFO })
	})
	worker.seek = vi.fn((_id: number, params: RemuxSeekParams) =>
		Promise.resolve({ video: { keyTime: params.time, clamped: false }, audio: { startTime: params.time, mime: AUDIO_MIME } })
	)
	worker.switchAudio = vi.fn((_id: number, params: RemuxAudioStartParams) =>
		Promise.resolve({ startTime: params.time, mime: AUDIO_MIME })
	)
})

afterEach(() => {
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
})

describe("MediaSource remux session", () => {
	it("switches audio from the resume position while the element has no metadata yet", async () => {
		const { session } = await open({ startTime: 600 })

		await session.selectAudio(3, "copy")

		const params = worker.switchAudio.mock.calls[0]?.[1]

		expect(params?.time).toBeCloseTo(599.9)
		expect(params?.horizon).toBeGreaterThan(600)
		session.dispose()
	})

	it("keeps the resume position across a rebuild before metadata", async () => {
		const { session, element } = await open({ startTime: 600 })

		// Dropping audio needs a MediaSource without an audio SourceBuffer.
		await session.selectAudio(2, "none")
		await settle()

		expect(worker.seek.mock.calls.at(-1)?.[1].time).toBe(600)

		element.loadMetadata()

		expect(element.currentTime).toBe(600)
		session.dispose()
	})

	it("lets a seek during a quota eviction restart without aborting the removal", async () => {
		const { session, element, failures } = await open()
		const { video } = buffersOf(lastMediaSource())

		element.loadMetadata()
		element.currentTime = 20
		await settle()

		const generation = worker.seek.mock.calls.at(-1)?.[1].generation ?? 0

		await appendGops(video, generation, [0, 6, 12, 18, 24])
		video.ranges = [[0, 30]]
		video.quotaOnce = true
		video.holdRemoves = true
		await worker.onEvent?.(segment("video", generation))
		await settle()

		// The append hit the quota and its eviction behind the playhead is in progress.
		expect(video.removes).toEqual([[0, expect.closeTo(18)]])

		element.currentTime = 200
		await settle()
		video.finishRemove()
		await settle()

		expect(worker.seek).toHaveBeenCalledTimes(3)
		expect(failures).toEqual([])
		session.dispose()
	})

	it("leaves no picture behind where the buffer is reported to start late", async () => {
		const { session, element, failures } = await open()
		const { video } = buffersOf(lastMediaSource())

		element.loadMetadata()
		element.currentTime = 20
		await settle()

		const generation = worker.seek.mock.calls.at(-1)?.[1].generation ?? 0

		await appendGops(video, generation, [8, 16, 24])
		video.startLag = 0.001
		video.ranges = [[8, 40]]
		video.quotaOnce = true
		await worker.onEvent?.(segment("video", generation))
		await settle()

		expect(video.removes).toHaveLength(1)
		expect(video.ranges).toEqual([[16, 40]])
		expect(failures).toEqual([])
		session.dispose()
	})

	it("holds each full SourceBuffer on its own wait without releasing the other", async () => {
		const { session, element, failures } = await open()
		const { video, audio } = buffersOf(lastMediaSource())

		element.loadMetadata()
		element.currentTime = 20
		await settle()

		const generation = worker.seek.mock.calls.at(-1)?.[1].generation ?? 0

		await appendGops(video, generation, [20, 20.5, 30])

		const appended = video.appendAttempts

		// Nothing behind the playhead to evict: each quota error shrinks the window and holds its track.
		video.ranges = [[20, 40]]
		audio.ranges = [[20, 40]]
		video.quotaAlways = true
		audio.quotaAlways = true
		await worker.onEvent?.(segment("video", generation))
		await settle()
		element.advance(21)
		await worker.onEvent?.(segment("audio", generation))
		await settle()

		expect(video.appendAttempts - appended).toBe(1)
		expect(audio.appendAttempts).toBe(1)

		// Only the video wait has seen the playhead move on enough: video evicts and retries, audio stays held.
		element.advance(22.5)
		await settle()

		expect(video.removes).toEqual([[0, expect.closeTo(20.5)]])
		expect(video.appendAttempts - appended).toBe(3)
		expect(audio.appendAttempts).toBe(1)
		expect(failures).toEqual([])
		session.dispose()
	})

	it("does not take its own removals on a ManagedMediaSource for the browser's eviction", async () => {
		FakeMediaSource.managed = true
		vi.stubGlobal("MediaSource", undefined)
		vi.stubGlobal("ManagedMediaSource", FakeMediaSource)

		const { session, element, failures } = await open()
		const { audio } = buffersOf(lastMediaSource())

		element.loadMetadata()
		await settle()
		audio.ranges = [[0, 40]]
		await session.selectAudio(3, "copy")
		await settle()

		expect(audio.removes).toEqual([[0, Number.POSITIVE_INFINITY]])
		expect(worker.seek).toHaveBeenCalledTimes(1)
		expect(failures).toEqual([])
		session.dispose()
	})

	it("refetches what a ManagedMediaSource evicts ahead within the refetch budget", async () => {
		FakeMediaSource.managed = true
		vi.stubGlobal("MediaSource", undefined)
		vi.stubGlobal("ManagedMediaSource", FakeMediaSource)

		const { session, element, failures } = await open()
		const { video } = buffersOf(lastMediaSource())

		element.loadMetadata()
		await settle()

		const aheads: number[] = [(await session.diagnostics()).ahead]

		for (let i = 0; i < 3; i++) {
			video.ranges = [[0, 40]]
			video.evict(20, 40)
			await settle()
			aheads.push((await session.diagnostics()).ahead)
		}

		expect(worker.seek).toHaveBeenCalledTimes(3)
		expect(aheads[1]).toBeLessThan(aheads[0] ?? 0)
		expect(failures.map(([reason]) => reason)).toEqual(["keyframeIntervalTooLarge"])
		session.dispose()
	})

	it("counts one eviction that reaches both SourceBuffers of a ManagedMediaSource once", async () => {
		FakeMediaSource.managed = true
		vi.stubGlobal("MediaSource", undefined)
		vi.stubGlobal("ManagedMediaSource", FakeMediaSource)

		const { session, element, failures } = await open()
		const { video, audio } = buffersOf(lastMediaSource())

		element.loadMetadata()
		await settle()

		const before = (await session.diagnostics()).ahead

		for (let i = 0; i < 2; i++) {
			video.ranges = [[0, 40]]
			audio.ranges = [[0, 40]]
			video.evict(20, 40)
			audio.evict(20, 40)
			await settle()
		}

		expect(worker.seek).toHaveBeenCalledTimes(3)
		expect((await session.diagnostics()).ahead).toBeCloseTo(before * 0.7 * 0.7)
		expect(failures).toEqual([])
		session.dispose()
	})

	it("fetches again from where a ManagedMediaSource cut the buffer, keeping what lies before it", async () => {
		FakeMediaSource.managed = true
		vi.stubGlobal("MediaSource", undefined)
		vi.stubGlobal("ManagedMediaSource", FakeMediaSource)

		const { session, element, failures } = await open()
		const { video, audio } = buffersOf(lastMediaSource())

		element.loadMetadata()
		await settle()

		const ahead = (await session.diagnostics()).ahead

		// Contiguous media, as two ranges only because this fake evicts whole ranges.
		video.ranges = [
			[0, 40],
			[40, 60]
		]
		audio.ranges = [
			[0, 40],
			[50, 60]
		]
		video.evict(40, 60)
		await settle()

		const params = worker.seek.mock.calls.at(-1)?.[1]

		expect(worker.seek).toHaveBeenCalledTimes(2)
		expect(params?.time).toBe(40)
		expect(params?.horizon).toBeCloseTo(Math.max(40, ahead * 0.7))
		// Nothing before the cut is dropped; what audio holds past it is fetched again with the rest.
		expect(video.removes).toEqual([])
		expect(audio.removes).toEqual([[50, 60]])
		expect(video.ranges).toEqual([[0, 40]])
		expect(failures).toEqual([])
		session.dispose()
	})

	it("restarts a file without an index at the playhead after an eviction", async () => {
		FakeMediaSource.managed = true
		vi.stubGlobal("MediaSource", undefined)
		vi.stubGlobal("ManagedMediaSource", FakeMediaSource)
		worker.open = vi.fn((_params: unknown, onEvent: EventSink) => {
			worker.onEvent = onEvent

			return Promise.resolve({ id: 1, info: { ...INFO, seekScansFile: true } })
		})

		const { session, element } = await open()
		const { video, audio } = buffersOf(lastMediaSource())

		element.loadMetadata()
		await settle()
		video.ranges = [
			[0, 40],
			[40, 60]
		]
		audio.ranges = [[0, 60]]
		video.evict(40, 60)
		await settle()

		expect(worker.seek.mock.calls.at(-1)?.[1].time).toBe(0)
		session.dispose()
	})

	it("claims range reads only while the element plays", async () => {
		const { session, element } = await open()

		expect(rangeReads.playing).toBe(false)
		await element.play()
		expect(rangeReads.playing).toBe(true)
		element.pause()
		expect(rangeReads.playing).toBe(false)
		await element.play()
		session.dispose()
		expect(rangeReads.playing).toBe(false)
	})

	it("stays quiet when the remux worker is ended at sign-out mid-play", async () => {
		const { session, element, failures } = await open()

		await element.play()
		worker.dead.reject(new DOMException("remux worker ended", "AbortError"))
		await settle()
		await session.selectAudio(3, "copy").catch(() => undefined)
		await settle()

		expect(failures).toEqual([])
		session.dispose()
	})

	it("reports a remux worker that dies mid-play", async () => {
		const { session, element, failures } = await open()

		await element.play()
		worker.dead.reject(new Error("remux worker is gone (crashed)"))
		await settle()

		expect(failures).toEqual([["remux", "remux worker is gone (crashed)"]])
		session.dispose()
	})

	it("cuts the back buffer in front of a key picture, never into the GOP that plays", async () => {
		const { session, element, failures } = await open()
		const { video, audio } = buffersOf(lastMediaSource())
		const generation = worker.seek.mock.calls.at(-1)?.[1].generation ?? 0

		// The first removal is due at once.
		vi.spyOn(performance, "now").mockReturnValue(60_000)
		element.loadMetadata()
		await worker.onEvent?.(segment("audio", generation))
		video.ranges = [[0, 66.7]]
		audio.ranges = [[0, 66.7]]
		await appendGops(video, generation, [0, 16.67, 33.33, 50])

		// 1 s lies between two key pictures: only audio, all key packets, is cut there.
		element.advance(11)
		await settle()

		expect(video.removes).toEqual([])
		expect(video.ranges).toEqual([[0, 66.7]])
		expect(audio.ranges).toEqual([[1, 66.7]])

		element.advance(27)
		await settle()

		expect(video.ranges).toEqual([[16.67, 66.7]])
		// Nothing was taken for the browser's eviction and fetched again.
		expect(worker.seek).toHaveBeenCalledTimes(1)
		expect(failures).toEqual([])
		session.dispose()
	})

	it("cuts what a previous start buffered at that start's key pictures", async () => {
		const { session, element, failures } = await open()
		const { video, audio } = buffersOf(lastMediaSource())
		const first = worker.seek.mock.calls.at(-1)?.[1].generation ?? 0

		vi.spyOn(performance, "now").mockReturnValue(60_000)
		element.loadMetadata()
		await worker.onEvent?.(segment("audio", first))
		await appendGops(video, first, [0, 3, 6, 9, 12, 15, 18, 21, 24])
		video.ranges = [[0, 25]]
		audio.ranges = [[0, 25]]
		element.currentTime = 24.8
		await settle()

		expect(worker.seek).toHaveBeenCalledTimes(2)

		// The restart kept [14.8, 24.8) extended to the next key picture, and starts over at 24.
		expect(video.ranges).toEqual([[15, 24.8]])

		const second = worker.seek.mock.calls.at(-1)?.[1].generation ?? 0

		await worker.onEvent?.(segment("audio", second))
		await appendGops(video, second, [24, 27, 30, 33])
		video.ranges = [[15, 40]]
		video.keyTimes = [15, 18, 21, 24, 27, 30, 33]
		audio.ranges = [[15, 40]]
		element.advance(32)
		await settle()

		expect(video.ranges).toEqual([[21, 40]])
		expect(failures).toEqual([])
		session.dispose()
	})

	it("plays the last GOP out before making room when no key picture lies behind the playhead", async () => {
		const { session, element, failures } = await open()
		const { video, audio } = buffersOf(lastMediaSource())
		const generation = worker.seek.mock.calls.at(-1)?.[1].generation ?? 0

		element.loadMetadata()
		audio.ranges = [[0, 20]]
		await worker.onEvent?.(segment("audio", generation))
		await appendGops(video, generation, [0])
		video.ranges = [[0, 8.3]]
		element.advance(7)
		video.quotaOnce = true
		await worker.onEvent?.(segment("video", generation, 8.3))
		await settle()

		expect(video.removes).toEqual([])

		const attempts = video.appendAttempts

		// The buffer runs dry: nothing ahead is left to lose.
		video.quotaOnce = true
		element.advance(8.25)
		await settle()

		expect(video.ranges).toEqual([])
		expect(video.appendAttempts - attempts).toBe(2)
		expect(failures).toEqual([])
		session.dispose()
	})

	it("shrinks the window once for a segment that is refused again and again", async () => {
		const { session, element, failures } = await open()
		const { video, audio } = buffersOf(lastMediaSource())
		const generation = worker.seek.mock.calls.at(-1)?.[1].generation ?? 0

		element.loadMetadata()
		audio.ranges = [[0, 40]]
		await worker.onEvent?.(segment("audio", generation))
		await appendGops(video, generation, [0])
		video.ranges = [[0, 20]]

		const { ahead } = await session.diagnostics()
		const attempts = video.appendAttempts

		// One GOP fills the buffer: nothing can go while it plays.
		video.quotaAlways = true
		await worker.onEvent?.(segment("video", generation, 20))
		await settle()

		for (const time of [2, 4, 6, 8]) {
			element.advance(time)
			await settle()
		}

		expect(video.appendAttempts - attempts).toBe(5)
		expect((await session.diagnostics()).ahead).toBeCloseTo(ahead * 0.7)

		// Another segment that finds no room shrinks it again.
		video.quotaAlways = false
		element.advance(10)
		await settle()
		video.quotaAlways = true
		await worker.onEvent?.(segment("video", generation, 24))
		await settle()

		expect((await session.diagnostics()).ahead).toBeCloseTo(ahead * 0.7 * 0.7)
		expect(failures).toEqual([])
		session.dispose()
	})

	it("starts over on an ended MediaSource when seeked to the end", async () => {
		const { session, element, failures } = await open()
		const mediaSource = lastMediaSource()
		const { video, audio } = buffersOf(mediaSource)

		element.loadMetadata()
		await settle()

		const playToEnd = async () => {
			const generation = worker.seek.mock.calls.at(-1)?.[1].generation ?? 0

			await worker.onEvent?.(segment("video", generation, 0))
			await worker.onEvent?.(segment("audio", generation))
			await settle()
			video.ranges = [[0, 6]]
			audio.ranges = [[0, 6]]
			await worker.onEvent?.({ type: "ended", kind: "video", generation })
			await worker.onEvent?.({ type: "ended", kind: "audio", generation })
			await settle()
		}

		await playToEnd()

		expect(mediaSource.readyState).toBe("ended")

		const attempts = video.appendAttempts

		element.currentTime = 6
		await settle()

		expect(worker.seek).toHaveBeenCalledTimes(2)

		await playToEnd()

		expect(video.removes).toEqual([])
		expect(video.appendAttempts - attempts).toBe(1)
		expect(mediaSource.readyState).toBe("ended")
		expect(failures).toEqual([])
		session.dispose()
	})

	it("takes over a warmed file without a port", async () => {
		const { session } = await open({ warmKey: "warm-1" })

		expect(worker.open.mock.calls[0]?.[0]).toEqual({ warmKey: "warm-1" })
		session.dispose()
	})
})

describe("a full buffer while the playhead stands still", () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	// Playing at 5 s with every video append refused and nothing behind the playhead to give up.
	async function openFull() {
		const opening = open()

		await vi.advanceTimersByTimeAsync(10)

		const opened = await opening
		const { video, audio } = buffersOf(lastMediaSource())
		const generation = worker.seek.mock.calls.at(-1)?.[1].generation ?? 0

		opened.element.loadMetadata()
		await opened.element.play()
		video.ranges = [[4, 15]]
		audio.ranges = [[4, 15]]
		await worker.onEvent?.(segment("audio", generation))
		await worker.onEvent?.(segment("video", generation, 4))
		await vi.advanceTimersByTimeAsync(10)
		opened.element.advance(5)
		video.quotaAlways = true
		await worker.onEvent?.(segment("video", generation, 15))
		// The poll that sees the playhead at 5 s.
		await vi.advanceTimersByTimeAsync(250)

		return { ...opened, video, audio }
	}

	it("ends playback once it outlasts the stall detection", async () => {
		const { session, failures } = await openFull()

		expect(failures).toEqual([])
		await vi.advanceTimersByTimeAsync(1500)

		expect(failures[0]).toEqual(["keyframeIntervalTooLarge", "playback stalled with the buffer full"])
		session.dispose()
	})

	it("is not a dead end while an audio switch waits for the new track's first fragment", async () => {
		const { session, element, audio, failures } = await openFull()

		worker.switchAudio.mockImplementation(async (_id, params) => {
			await new Promise(resolve => setTimeout(resolve, 2000))

			return { startTime: params.time, mime: AUDIO_MIME }
		})

		const switched = session.selectAudio(3, "copy")

		await vi.advanceTimersByTimeAsync(2010)
		await switched

		const generation = worker.switchAudio.mock.calls[0]?.[1].generation ?? 0

		// The worker answers with the first packet read and sends the file type box; the first fragment takes longer.
		await worker.onEvent?.(segment("audio", generation))
		await vi.advanceTimersByTimeAsync(2000)

		expect(failures).toEqual([])

		audio.ranges = [[4, 15]]
		await worker.onEvent?.(segment("audio", generation))
		element.advance(5.2)
		await vi.advanceTimersByTimeAsync(500)

		expect(failures).toEqual([])

		// Watched again from there on.
		await vi.advanceTimersByTimeAsync(1500)

		expect(failures[0]).toEqual(["keyframeIntervalTooLarge", "playback stalled with the buffer full"])
		session.dispose()
	})

	it("is not a dead end while the playhead waits for more audio", async () => {
		const { session, element, audio, failures } = await openFull()
		const switched = session.selectAudio(3, "copy")

		await vi.advanceTimersByTimeAsync(10)
		await switched

		const generation = worker.switchAudio.mock.calls[0]?.[1].generation ?? 0

		audio.ranges = [[4.9, 5.9]]
		await worker.onEvent?.(segment("audio", generation))
		element.advance(5.9)
		await vi.advanceTimersByTimeAsync(3000)

		expect(failures).toEqual([])

		// The audio goes on after a gap in the file: nothing that is still to come moves the playhead.
		audio.ranges = [
			[4.9, 5.9],
			[30, 31]
		]
		await worker.onEvent?.(segment("audio", generation))
		await vi.advanceTimersByTimeAsync(1750)

		expect(failures[0]).toEqual(["keyframeIntervalTooLarge", "playback stalled with the buffer full"])
		session.dispose()
	})

	it("is no dead end while paused, nor right after playback resumes", async () => {
		const { session, element, failures } = await openFull()

		element.pause()
		await vi.advanceTimersByTimeAsync(3000)
		await element.play()
		await vi.advanceTimersByTimeAsync(500)

		expect(failures).toEqual([])
		session.dispose()
	})

	it("is still reported when a new MediaSource for another audio type never starts playing", async () => {
		const { session, element, failures } = await openFull()

		worker.switchAudio.mockImplementation((_id, params) =>
			Promise.resolve({ startTime: params.time, mime: 'audio/mp4; codecs="opus"' })
		)
		element.play = () => new Promise<void>(() => undefined)

		const switched = session.selectAudio(3, "copy")

		await vi.advanceTimersByTimeAsync(10)

		const { video, audio } = buffersOf(lastMediaSource())
		const generation = worker.seek.mock.calls.at(-1)?.[1].generation ?? 0

		expect(mediaSources.size).toBe(2)
		element.loadMetadata()
		video.ranges = [[4, 5]]
		audio.ranges = [[4, 15]]
		video.quotaAlways = true
		await worker.onEvent?.(segment("audio", generation))
		await worker.onEvent?.(segment("video", generation, 4))
		await vi.advanceTimersByTimeAsync(10)

		// Audio is appended while the element waits to play.
		expect(audio.appendAttempts).toBe(1)
		await switched
		await vi.advanceTimersByTimeAsync(2000)

		expect(failures[0]?.[0]).toBe("keyframeIntervalTooLarge")
		session.dispose()
	})
})
