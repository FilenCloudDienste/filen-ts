import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AnyFile } from "@filen/sdk-rs"

// Same leader-mock rationale as audioEngine.test.ts: the engine's output-prefs persistence goes through
// the real kv adapter, which needs a fake storage leader under node.
const { fakeStore } = vi.hoisted(() => ({ fakeStore: new Map<string, string>() }))

vi.mock("@/lib/storage/leader", () => ({
	acquireStorage: () =>
		Promise.resolve({
			role: "leader" as const,
			api: {
				open: () => Promise.resolve(undefined),
				kvGet: (key: string) => Promise.resolve(fakeStore.get(key) ?? null),
				kvSet: (key: string, value: string) => {
					fakeStore.set(key, value)

					return Promise.resolve()
				},
				kvDelete: (key: string) => {
					fakeStore.delete(key)

					return Promise.resolve()
				},
				kvKeys: (prefix: string) => Promise.resolve([...fakeStore.keys()].filter(k => k.startsWith(prefix)))
			}
		})
}))

import { useAudioStore } from "@/features/audio/store/useAudioStore"
import { mediaFailureDTO } from "@/lib/media/mediaFailure"
import { ErrorWithDTO } from "@/lib/sdk/errors"
import {
	AudioEngine,
	type AudioElementAdapter,
	type AudioElementEvents,
	type AudioEngineDeps,
	type TrackSource
} from "@/features/audio/lib/engine"
import { loadedUrl, urlSource } from "@/tests/audioTestSources"

// Every source the engine released, by URL.
const released: string[] = []
import { backfillTrackDuration, getTrackTags, putTrackTags, resetTrackTags } from "@/features/audio/store/useTrackTagsStore"
import type { TrackTagRecord } from "@/features/audio/lib/trackTags.logic"
import type { ElementSample, QueueTrack } from "@/features/audio/store/audioQueue"

function record(title: string, cover: boolean): TrackTagRecord {
	return { title, artist: null, album: null, durationSec: null, cover, parsed: true, at: 0 }
}

function track(uuid: string): QueueTrack {
	return { uuid, name: uuid, mime: "audio/mpeg", contentType: "audio/mpeg", file: {} as unknown as AnyFile }
}

async function flush(): Promise<void> {
	for (let i = 0; i < 60; i++) {
		await Promise.resolve()
	}
}

interface FakeElement {
	adapter: AudioElementAdapter
	calls: { load: string[]; play: number; pause: number; clear: number; dispose: number; rebindCount: number }
	fire: (name: Exclude<keyof AudioElementEvents, "onMediaEvent">) => void
	failFormat: () => void
	// A failure whose classification resolves only when `classified` does.
	failLater: (classified: Promise<"format" | "other">) => void
	setSample: (next: Partial<ElementSample>) => void
	setPlayImpl: (impl: () => Promise<void>) => void
}

function makeFakeElement(initialEvents: AudioElementEvents): FakeElement {
	const calls = { load: [] as string[], play: 0, pause: 0, clear: 0, dispose: 0, rebindCount: 0 }
	let events = initialEvents
	let sample: ElementSample = { currentTimeMs: 0, durationMs: 0, paused: true, ended: false }
	let playImpl: () => Promise<void> = () => Promise.resolve()

	const adapter: AudioElementAdapter = {
		load: source => {
			calls.load.push(loadedUrl(source))
		},
		play: () => {
			calls.play++

			return playImpl()
		},
		pause: () => {
			calls.pause++
		},
		seek: () => undefined,
		clear: () => {
			calls.clear++
		},
		setVolume: () => undefined,
		setMuted: () => undefined,
		sample: () => sample,
		rebind: nextEvents => {
			events = nextEvents
			calls.rebindCount++
		},
		dispose: () => {
			calls.dispose++
		}
	}

	return {
		adapter,
		calls,
		fire: name => {
			if (name === "onError") {
				events.onError(() => Promise.resolve(mediaFailureDTO("other")))
			} else {
				events[name]()
			}
		},
		// As the real adapter: the classification reads the element's error, which emptying it clears.
		failFormat: () => {
			const clears = calls.clear

			events.onError(() => Promise.resolve(calls.clear === clears ? mediaFailureDTO("format") : null))
		},
		failLater: classified => {
			events.onError(() => classified.then(kind => mediaFailureDTO(kind)))
		},
		setSample: next => {
			sample = { ...sample, ...next }
		},
		setPlayImpl: impl => {
			playImpl = impl
		}
	}
}

interface Harness {
	engine: AudioEngine
	mainFakes: FakeElement[]
	prefetchFakes: FakeElement[]
	resolveSource: ReturnType<typeof vi.fn<(t: QueueTrack, signal: AbortSignal) => Promise<TrackSource>>>
	resolveCover: ReturnType<typeof vi.fn<(t: QueueTrack) => Promise<{ cover: Blob | null } | null>>>
}

// Every engine a test built: disposed after it, so none stays subscribed to the shared stores.
const engines: AudioEngine[] = []

function makeEngine(deps: AudioEngineDeps): AudioEngine {
	const engine = new AudioEngine(deps)

	engines.push(engine)

	return engine
}

function makeHarness(): Harness {
	const mainFakes: FakeElement[] = []
	const prefetchFakes: FakeElement[] = []
	const resolveSource = vi.fn<(t: QueueTrack, signal: AbortSignal) => Promise<TrackSource>>(t =>
		Promise.resolve(urlSource(`src:${t.uuid}`, released))
	)
	// The real service records the track's tags as part of reading its cover; the fake does the same.
	const resolveCover = vi.fn<(t: QueueTrack) => Promise<{ cover: Blob | null } | null>>(t => {
		putTrackTags(t.uuid, record(t.uuid, false))

		return Promise.resolve({ cover: null })
	})

	const deps: AudioEngineDeps = {
		createElement: events => {
			const fake = makeFakeElement(events)

			mainFakes.push(fake)

			return fake.adapter
		},
		createPrefetchElement: events => {
			const fake = makeFakeElement(events)

			prefetchFakes.push(fake)

			return fake.adapter
		},
		resolveSource,
		resolveCover
	}

	return { engine: makeEngine(deps), mainFakes, prefetchFakes, resolveSource, resolveCover }
}

function resetStore(): void {
	useAudioStore.setState({
		queue: [],
		currentIndex: 0,
		status: "idle",
		positionMs: 0,
		durationMs: 0,
		shuffleEnabled: false,
		loopMode: "off",
		shuffleOrder: [],
		lastError: null,
		coverUrlsByUuid: {}
	})
}

beforeEach(() => {
	released.length = 0
	fakeStore.clear()
	resetStore()
	resetTrackTags()
})

afterEach(() => {
	for (const engine of engines.splice(0)) {
		engine.dispose()
	}
})

describe("prefetch — one-ahead warm-up", () => {
	it("resolves and warms the next track right after the current one starts playing", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		expect(h.resolveSource).toHaveBeenCalledTimes(2)
		expect(h.resolveSource).toHaveBeenNthCalledWith(2, track("b"), expect.any(AbortSignal))
		expect(h.prefetchFakes).toHaveLength(1)
		expect(h.prefetchFakes[0]?.calls.load).toEqual(["src:b"])
		// Never played while merely warming.
		expect(h.prefetchFakes[0]?.calls.play).toBe(0)
	})

	it("never warms when nothing is next (single-track queue, loop off)", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a")], 0)
		await flush()

		expect(h.prefetchFakes).toHaveLength(0)
		expect(h.resolveSource).toHaveBeenCalledTimes(1)
	})

	it("is a no-op when no prefetch dep is supplied — zero extra resolves, zero extra elements", async () => {
		const resolveSource = vi.fn<(t: QueueTrack) => Promise<TrackSource>>(t => Promise.resolve(urlSource(`src:${t.uuid}`, released)))
		const engine = makeEngine({ createElement: events => makeFakeElement(events).adapter, resolveSource })

		await engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		expect(resolveSource).toHaveBeenCalledTimes(1)
	})
})

describe("prefetch — promote on advance", () => {
	it("promotes the warmed element instead of resolving/loading a fresh one", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
		await flush()

		const callsBeforeSkip = h.resolveSource.mock.calls.length

		await h.engine.skipNext()
		await flush()

		// Only ONE new resolveSource — the fresh one-ahead prefetch for "c" — not a re-resolve of "b".
		expect(h.resolveSource.mock.calls.length).toBe(callsBeforeSkip + 1)
		expect(h.resolveSource).toHaveBeenLastCalledWith(track("c"), expect.any(AbortSignal))

		// The element that warmed "b" is the one now playing, rebound exactly once, never reloaded.
		expect(h.prefetchFakes[0]?.calls.play).toBe(1)
		expect(h.prefetchFakes[0]?.calls.rebindCount).toBe(1)
		expect(h.prefetchFakes[0]?.calls.load).toEqual(["src:b"])

		// The outgoing cold-started "a" element was retired.
		expect(h.mainFakes[0]?.calls.dispose).toBe(1)
		expect(useAudioStore.getState().currentIndex).toBe(1)
		expect(useAudioStore.getState().status).toBe("playing")
	})

	it("holds on a promoted track whose play() the browser refused (a background advance) instead of skipping it", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
		await flush()

		h.prefetchFakes[0]?.setPlayImpl(() => Promise.reject(new DOMException("needs a gesture", "NotAllowedError")))
		h.mainFakes[0]?.fire("onEnded")
		await flush()

		expect(useAudioStore.getState().currentIndex).toBe(1)
		expect(useAudioStore.getState().status).toBe("paused")
		expect(useAudioStore.getState().lastError).toBeNull()

		h.prefetchFakes[0]?.setPlayImpl(() => Promise.resolve())
		h.engine.resume()
		await flush()

		expect(h.prefetchFakes[0]?.calls.play).toBe(2)
		expect(useAudioStore.getState().currentIndex).toBe(1)
		expect(useAudioStore.getState().status).toBe("playing")
	})

	it("publishes the promoted element's duration — its own durationchange fired into the inert warm-up events", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		// The warm-up reached metadata while silently buffering: it fired durationchange into the inert
		// events, and a loaded element never re-fires it, so promotion is the last chance to read it.
		h.prefetchFakes[0]?.setSample({ durationMs: 60_000 })
		useAudioStore.getState().setDuration(120_000)

		await h.engine.skipNext()
		await flush()

		expect(h.prefetchFakes[0]?.calls.play).toBe(1)
		// Not the outgoing track's 120s, and not the 0 setCurrent wrote — a dead, disabled scrubber.
		expect(useAudioStore.getState().durationMs).toBe(60_000)
	})

	it("keeps at most one element warmed ahead at a time", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
		await flush()
		expect(h.prefetchFakes).toHaveLength(1)

		await h.engine.skipNext()
		await flush()

		expect(h.prefetchFakes).toHaveLength(2)
		expect(h.prefetchFakes[1]?.calls.load).toEqual(["src:c"])
	})
})

describe("prefetch — a service worker that was stopped", () => {
	it("loads a promoted track again when its stream was lost, instead of skipping it", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const h = makeHarness()

			// Every source here reports its stream lost when it fails (the worker no longer holds it).
			h.resolveSource.mockImplementation(t => Promise.resolve({ ...urlSource(`src:${t.uuid}`, released), lost: () => true }))
			await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
			await flush()

			// The warm registration went with the worker: the promoted element's first request 404s.
			h.prefetchFakes[0]?.setPlayImpl(() => Promise.reject(new ErrorWithDTO(mediaFailureDTO("other"))))
			h.mainFakes[0]?.fire("onEnded")
			await flush()

			expect(useAudioStore.getState().currentIndex).toBe(1)
			expect(useAudioStore.getState().status).toBe("loading")

			h.prefetchFakes[0]?.setPlayImpl(() => Promise.resolve())
			vi.advanceTimersByTime(1_000)
			await flush()

			expect(h.resolveSource.mock.calls.map(([t]) => t.uuid).filter(uuid => uuid === "b")).toHaveLength(2)
			expect(useAudioStore.getState().currentIndex).toBe(1)
			expect(useAudioStore.getState().status).toBe("playing")
		} finally {
			vi.useRealTimers()
		}
	})

	it("skips a promoted track at once whose failure was not its stream's loss", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
		await flush()

		h.prefetchFakes[0]?.setPlayImpl(() => Promise.reject(new ErrorWithDTO(mediaFailureDTO("other"))))
		h.mainFakes[0]?.fire("onEnded")
		await flush()

		expect(useAudioStore.getState().currentIndex).toBe(2)
	})
})

describe("prefetch — teardown on jump / rebuild", () => {
	it("tears down a stale warm-up when jumping to a track that isn't the warmed one", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
		await flush()

		await h.engine.playIndex(2)
		await flush()

		expect(h.prefetchFakes[0]?.calls.dispose).toBe(1)
	})

	it.each(["its source resolves", "its play() is pending"])(
		"warms the track after a picked one paused while %s, once it resumes",
		async when => {
			const h = makeHarness()

			await h.engine.enqueueAndPlay([track("a"), track("b"), track("c"), track("d")], 0)
			await flush()

			const gate = Promise.withResolvers<undefined>()

			if (when === "its source resolves") {
				h.resolveSource.mockImplementationOnce(async t => {
					await gate.promise

					return urlSource(`src:${t.uuid}`, released)
				})
			} else {
				h.mainFakes[0]?.setPlayImpl(() => gate.promise)
			}

			void h.engine.playIndex(2)
			await flush()
			h.engine.pause()
			gate.resolve(undefined)
			await flush()
			h.engine.resume()
			await flush()

			const live = h.prefetchFakes.filter(fake => fake.calls.dispose === 0)

			expect(live.map(fake => fake.calls.load)).toEqual([["src:d"]])
			expect(h.resolveSource.mock.calls.map(([t]) => t.uuid)).toEqual(["a", "b", "c", "d"])

			// Nothing changed since: a pause and resume costs nothing.
			h.engine.pause()
			h.engine.resume()
			await flush()

			expect(h.resolveSource).toHaveBeenCalledTimes(4)
		}
	)

	it("keeps the warmed first track of the next shuffle lap through pauses", async () => {
		const h = makeHarness()

		useAudioStore.setState({ loopMode: "all" })
		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c"), track("d")], 0, { shuffle: true })
		await flush()

		for (let i = 0; i < 3; i++) {
			await h.engine.skipNext()
			await flush()
		}

		const resolves = h.resolveSource.mock.calls.length
		const live = h.prefetchFakes.at(-1)

		const random = vi.spyOn(Math, "random")

		// A reshuffle on any of these resumes would put another track first.
		for (const draw of [0, 0.3, 0.6, 0.9]) {
			random.mockReturnValue(draw)
			h.engine.pause()
			h.engine.resume()
			await flush()
		}

		expect(h.resolveSource).toHaveBeenCalledTimes(resolves)
		expect(live?.calls.dispose).toBe(0)
	})

	// With "a" pinned the shuffle swaps the other two once: a draw of 0.5 or above keeps "b" next, below puts "c" next.
	it.each([
		{ random: 0.75, next: "b", resolves: 2 },
		{ random: 0.25, next: "c", resolves: 3 }
	])("a shuffle toggle that puts $next next resolves $resolves times", async ({ random, next, resolves }) => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
		await flush()
		expect(h.prefetchFakes).toHaveLength(1)

		vi.spyOn(Math, "random").mockReturnValue(random)
		h.engine.setShuffleEnabled(true)
		await flush()

		const { queue, shuffleOrder } = useAudioStore.getState()
		const live = h.prefetchFakes.filter(fake => fake.calls.dispose === 0)

		expect(queue[shuffleOrder[1] ?? -1]?.uuid).toBe(next)
		expect(live).toHaveLength(1)
		expect(live[0]?.calls.load).toEqual([`src:${next}`])
		// "b" still next keeps the warm element; "c" next re-warms once.
		expect(h.resolveSource).toHaveBeenCalledTimes(resolves)
	})

	it("a loop toggle mid-queue keeps the warmed next track instead of re-resolving it", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
		await flush()

		h.engine.setLoopMode("all")
		h.engine.setLoopMode("one")
		h.engine.setLoopMode("off")
		await flush()

		expect(h.resolveSource).toHaveBeenCalledTimes(2)
		expect(h.prefetchFakes).toHaveLength(1)
		expect(h.prefetchFakes[0]?.calls.dispose).toBe(0)
	})

	it("a loop toggle while the next track is still resolving lets that warm-up finish", async () => {
		const h = makeHarness()
		const signals: AbortSignal[] = []
		let finishB: (source: TrackSource) => void = () => undefined

		h.resolveSource.mockImplementation((t, signal) => {
			if (t.uuid !== "b") {
				return Promise.resolve(urlSource(`src:${t.uuid}`, released))
			}

			signals.push(signal)

			return new Promise<TrackSource>(resolve => {
				finishB = resolve
			})
		})

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
		await flush()

		h.engine.setLoopMode("all")
		await flush()

		expect(signals).toHaveLength(1)
		expect(signals[0]?.aborted).toBe(false)

		finishB(urlSource("src:b", released))
		await flush()

		expect(h.prefetchFakes).toHaveLength(1)
		expect(h.prefetchFakes[0]?.calls.load).toEqual(["src:b"])
	})

	it("shuffle-play sets shuffle inside the queue swap, never warming the outgoing queue's next track", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
		await flush()
		h.resolveSource.mockClear()

		await h.engine.enqueueAndPlay([track("x"), track("y"), track("z")], 0, { shuffle: true })
		await flush()

		const state = useAudioStore.getState()

		expect(state.shuffleEnabled).toBe(true)
		expect(state.shuffleOrder).toHaveLength(3)
		expect(h.resolveSource.mock.calls.map(call => call[0].uuid).every(uuid => ["x", "y", "z"].includes(uuid))).toBe(true)
	})

	it("tearing a warm-up down aborts its in-flight resolve", async () => {
		const h = makeHarness()
		const signals = new Map<string, AbortSignal>()

		h.resolveSource.mockImplementation((t, signal) => {
			signals.set(t.uuid, signal)

			return t.uuid === "b" ? new Promise<TrackSource>(() => undefined) : Promise.resolve(urlSource(`src:${t.uuid}`, released))
		})

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
		await flush()
		expect(signals.get("b")?.aborted).toBe(false)

		await h.engine.playIndex(2)
		await flush()

		expect(signals.get("b")?.aborted).toBe(true)
	})

	it("tears down on clearQueue", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		h.engine.clearQueue()

		expect(h.prefetchFakes[0]?.calls.dispose).toBe(1)
	})

	it("tears down on dispose, releasing the warmed source", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()
		expect(h.prefetchFakes[0]?.calls.load).toEqual(["src:b"])

		h.engine.dispose()

		expect(h.prefetchFakes[0]?.calls.dispose).toBe(1)
		expect(released).toContain("src:b")
	})

	it("tears down a stale cross-queue prefetch instead of promoting it into an unrelated track", async () => {
		const h = makeHarness()

		// Arm a prefetch at raw index 1 ("b") off the first queue.
		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
		await flush()
		expect(h.prefetchFakes).toHaveLength(1)
		expect(h.prefetchFakes[0]?.calls.load).toEqual(["src:b"])

		// A completely different queue, started at the SAME raw index the stale prefetch happens to be
		// warmed at — loadAndPlay must not mistake this coincidence for "already warm".
		await h.engine.enqueueAndPlay([track("x"), track("y"), track("z")], 1)
		await flush()

		// The stale "b" element from the old queue is retired, never promoted into playback.
		expect(h.prefetchFakes[0]?.calls.dispose).toBe(1)
		expect(h.prefetchFakes[0]?.calls.play).toBe(0)

		// The new current track "y" is genuinely resolved, loaded, and played.
		const state = useAudioStore.getState()

		expect(state.queue[state.currentIndex]?.uuid).toBe("y")
		expect(h.mainFakes.some(fake => fake.calls.load.includes("src:y") && fake.calls.play > 0)).toBe(true)
	})

	it("a queue replace invalidates a warm-up still awaiting its source, not just an already-warm one", async () => {
		const h = makeHarness()
		const deferred = new Map<string, (s: TrackSource) => void>()

		// "b" (the old queue's one-ahead target) and "y" (the new queue's current track) resolve only
		// when released; everything else resolves immediately.
		h.resolveSource.mockImplementation(t => {
			if (t.uuid === "b" || t.uuid === "y") {
				return new Promise<TrackSource>(resolve => {
					deferred.set(t.uuid, resolve)
				})
			}

			return Promise.resolve(urlSource(`src:${t.uuid}`, released))
		})

		// Old queue: "a" plays instantly; its warm-up for "b" is left IN FLIGHT (no element created yet —
		// the element only exists once the source resolves).
		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
		await flush()
		expect(deferred.has("b")).toBe(true)
		expect(h.prefetchFakes).toHaveLength(0)

		// Replace the queue while that warm-up is still pending. The new current track "y" is also held
		// pending, so the new queue has NOT scheduled its own warm-up yet — the teardown inside
		// enqueueAndPlay is the ONLY thing standing between the stale continuation and the slot.
		const second = h.engine.enqueueAndPlay([track("x"), track("y"), track("z")], 1)

		await flush()
		deferred.get("b")?.(urlSource("src:b", released))
		await flush()

		// The superseded continuation must bail at the staleness guard instead of resurrecting the slot
		// with the OLD queue's bytes at a raw index that now belongs to a different track.
		expect(h.prefetchFakes.flatMap(fake => fake.calls.load)).not.toContain("src:b")

		// Releasing the new track lets playback and the new queue's own warm-up proceed normally.
		deferred.get("y")?.(urlSource("src:y", released))
		await second
		await flush()

		expect(h.mainFakes.some(fake => fake.calls.load.includes("src:y") && fake.calls.play > 0)).toBe(true)
		expect(h.prefetchFakes.flatMap(fake => fake.calls.load)).toContain("src:z")
	})
})

describe("prefetch — single-track loop all", () => {
	it("never warms the track already playing, and replays it in place at the end", async () => {
		const h = makeHarness()

		useAudioStore.setState({ loopMode: "all" })
		await h.engine.enqueueAndPlay([track("a")], 0)
		await flush()

		expect(h.prefetchFakes).toHaveLength(0)
		expect(h.resolveSource).toHaveBeenCalledTimes(1)

		h.mainFakes[0]?.setSample({ durationMs: 90_000 })
		await h.engine.handleTrackEnd()
		await flush()

		expect(h.resolveSource).toHaveBeenCalledTimes(1)
		expect(h.mainFakes).toHaveLength(1)
		expect(h.mainFakes[0]?.calls.play).toBe(2)
		expect(h.prefetchFakes).toHaveLength(0)
		expect(useAudioStore.getState().status).toBe("playing")
		expect(useAudioStore.getState().durationMs).toBe(90_000)
	})
})

describe("prefetch — warm-up failure", () => {
	it("clears the slot without touching current playback", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		h.prefetchFakes[0]?.fire("onError")
		await flush()

		expect(useAudioStore.getState().status).toBe("playing")
		expect(useAudioStore.getState().currentIndex).toBe(0)
		expect(useAudioStore.getState().lastError).toBeNull()
		expect(released).toEqual(["src:b"])
	})

	it("demotes a warmed track the browser cannot decode, so it resolves to its other route", async () => {
		const h = makeHarness()
		const demote = vi.fn()

		h.resolveSource.mockImplementation(t => Promise.resolve({ ...urlSource(`src:${t.uuid}`, released), demote }))

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		h.prefetchFakes[0]?.fire("onError")
		await flush()

		expect(demote).not.toHaveBeenCalled()

		h.engine.setLoopMode("all")
		await flush()
		h.prefetchFakes.at(-1)?.failFormat()
		await flush()

		expect(demote).toHaveBeenCalledOnce()
		expect(useAudioStore.getState().currentIndex).toBe(0)
		expect(useAudioStore.getState().lastError).toBeNull()
	})
})

describe("prefetch — failure while classifying", () => {
	it("never promotes a warm-up that failed: the track loads cold, even before the failure is classified", async () => {
		const h = makeHarness()
		const classified = Promise.withResolvers<"format" | "other">()

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		h.prefetchFakes[0]?.failLater(classified.promise)
		await h.engine.skipNext()
		await flush()

		expect(h.prefetchFakes[0]?.calls.rebindCount).toBe(0)
		expect(h.mainFakes[0]?.calls.load).toEqual(["src:a", "src:b"])
		expect(useAudioStore.getState().status).toBe("playing")
		expect(useAudioStore.getState().lastError).toBeNull()

		classified.resolve("other")
		await flush()

		expect(h.prefetchFakes[0]?.calls.dispose).toBe(1)
		expect(released).toContain("src:b")
	})
})

describe("metadata extraction — current + one-ahead only", () => {
	it("reads covers for exactly the current and prefetched track, never the rest of the queue", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c"), track("d")], 0)
		await flush()

		const read = h.resolveCover.mock.calls.map(call => call[0].uuid).sort()

		expect(read).toEqual(["a", "b"])
	})

	it("skips the read for a track whose tags say it has no cover", async () => {
		const h = makeHarness()

		putTrackTags("a", record("A", false))

		await h.engine.enqueueAndPlay([track("a")], 0)
		await flush()

		expect(h.resolveCover).not.toHaveBeenCalled()
	})

	it("asks about a known track that holds a picture stream, so its verdict is made this session", async () => {
		const h = makeHarness()

		putTrackTags("a", { ...record("A", false), oggVideo: { codec: "vp8", codecString: "vp8", width: 320, height: 240 } })
		putTrackTags("b", { ...record("B", false), oggVideo: null })

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		expect(h.resolveCover.mock.calls.map(call => call[0].uuid)).toEqual(["a"])
	})

	it("reads again a cover the LRU evicted", async () => {
		const h = makeHarness()

		h.resolveCover.mockImplementation(t => {
			putTrackTags(t.uuid, record(t.uuid, true))

			return Promise.resolve({ cover: new Blob([t.uuid], { type: "image/webp" }) })
		})

		const tracks = Array.from({ length: 11 }, (_, i) => track(`t${String(i)}`))

		await h.engine.enqueueAndPlay(tracks, 0)
		await flush()

		expect(useAudioStore.getState().coverUrlsByUuid["t0"]).toBeDefined()

		for (let i = 1; i < 10; i++) {
			await h.engine.skipNext()
			await flush()
		}

		// Ten tracks later t0's cover URL has left the 8-entry LRU.
		expect(useAudioStore.getState().coverUrlsByUuid["t0"]).toBeUndefined()
		h.resolveCover.mockClear()

		await h.engine.playIndex(0)
		await flush()

		expect(h.resolveCover.mock.calls.map(call => call[0].uuid)).toContain("t0")
		expect(useAudioStore.getState().coverUrlsByUuid["t0"]).toBeDefined()
	})

	it("asks again on the next load when a read could not complete", async () => {
		const h = makeHarness()

		h.resolveCover.mockResolvedValueOnce(null)

		await h.engine.enqueueAndPlay([track("a")], 0)
		await flush()

		expect(getTrackTags("a")).toBeUndefined()

		await h.engine.playIndex(0)
		await flush()

		expect(h.resolveCover.mock.calls.filter(call => call[0].uuid === "a")).toHaveLength(2)
		expect(getTrackTags("a")).toEqual(record("a", false))
	})

	it("publishes the tags of a track whose cover could not be read", async () => {
		const setMetadata = vi.fn<NonNullable<AudioEngineDeps["mediaSession"]>["setMetadata"]>()
		const engine = makeEngine({
			createElement: events => makeFakeElement(events).adapter,
			resolveSource: t => Promise.resolve(urlSource(`src:${t.uuid}`, released)),
			resolveCover: t => {
				putTrackTags(t.uuid, record(t.uuid, true))

				return Promise.resolve(null)
			},
			mediaSession: { setMetadata, setPlaybackState: () => undefined, setPositionState: () => undefined }
		})

		await engine.enqueueAndPlay([track("a")], 0)
		await flush()

		expect(setMetadata.mock.lastCall?.[1]).toEqual(record("a", true))
		expect(setMetadata.mock.lastCall?.[2]).toBeNull()
	})

	it("fills a missing duration from the media element, never overriding a tagged one", async () => {
		const h = makeHarness()

		putTrackTags("a", record("A", false))
		putTrackTags("b", { ...record("B", false), durationSec: 100 })

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		h.mainFakes[0]?.setSample({ durationMs: 212_400 })
		h.mainFakes[0]?.fire("onDurationChange")

		expect(getTrackTags("a")?.durationSec).toBe(212)

		backfillTrackDuration("b", 55)

		expect(getTrackTags("b")?.durationSec).toBe(100)
	})

	it("is a no-op when no resolveCover dep is supplied", async () => {
		const engine = makeEngine({
			createElement: events => makeFakeElement(events).adapter,
			resolveSource: t => Promise.resolve(urlSource(`src:${t.uuid}`, released))
		})

		await expect(engine.enqueueAndPlay([track("a"), track("b")], 0)).resolves.toBeUndefined()
	})
})
