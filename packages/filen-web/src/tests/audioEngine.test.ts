import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AnyFile } from "@filen/sdk-rs"

// The engine imports the store, which imports the kv adapter → leader (real election needs
// navigator.locks/BroadcastChannel/workers, absent under node). Replace leader with a Map-backed fake,
// exactly like adapter.test.ts, so the store + prefs persistence work end to end.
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
import { MEDIA_FORMAT_UNSUPPORTED, mediaFailureDTO } from "@/lib/media/mediaFailure"
import { ErrorWithDTO, plainErrorDTO } from "@/lib/sdk/errors"
import { log } from "@/lib/log"
import { MediaSessionOwners } from "@/lib/media/mediaSessionOwner"
import { claimOnPlay } from "@/features/audio/lib/mediaSession"
import { setMediaVolume, toggleMediaMuted, useMediaVolumeStore } from "@/lib/media/mediaVolume"
import {
	AudioEngine,
	STALL_LOG_MS,
	type AudioElementAdapter,
	type AudioElementEvents,
	type AudioEngineDeps,
	type TrackSource
} from "@/features/audio/lib/engine"
import type { AudioOutput } from "@/features/audio/lib/audioOutput"
import { DEFAULT_SMOOTH_TRANSITIONS_PREFS } from "@/features/audio/lib/smoothTransitions.types"
import { useSmoothTransitionsStore } from "@/features/audio/store/useSmoothTransitionsStore"
import { loadedUrl, urlSource } from "@/tests/audioTestSources"

// Every source the engine released, by URL.
const released: string[] = []
import type { ElementSample, QueueTrack } from "@/features/audio/store/audioQueue"

function track(uuid: string): QueueTrack {
	return { uuid, name: uuid, mime: "audio/mpeg", contentType: "audio/mpeg", file: {} as unknown as AnyFile }
}

// Drain the microtask queue so the fire-and-forget auto-skip / persist chains settle before asserting.
async function flush(): Promise<void> {
	for (let i = 0; i < 60; i++) {
		await Promise.resolve()
	}
}

interface FakeElement {
	adapter: AudioElementAdapter
	calls: {
		load: string[]
		play: number
		pause: number
		seek: number[]
		clear: number
		dispose: number
		volume: number[]
		muted: boolean[]
	}
	setSample: (sample: ElementSample) => void
	setPlayImpl: (impl: () => Promise<void>) => void
}

function makeFakeElement(): FakeElement {
	const calls = {
		load: [] as string[],
		play: 0,
		pause: 0,
		seek: [] as number[],
		clear: 0,
		dispose: 0,
		volume: [] as number[],
		muted: [] as boolean[]
	}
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
		seek: seconds => {
			calls.seek.push(seconds)
		},
		clear: () => {
			calls.clear++
		},
		setVolume: volume => {
			calls.volume.push(volume)
		},
		setMuted: muted => {
			calls.muted.push(muted)
		},
		sample: () => sample,
		// This suite never supplies createPrefetchElement, so rebind is never actually exercised here —
		// see audioPrefetch.test.ts for the promotion/rebind path.
		rebind: () => undefined,
		dispose: () => {
			calls.dispose++
		}
	}

	return {
		adapter,
		calls,
		setSample: next => {
			sample = next
		},
		setPlayImpl: impl => {
			playImpl = impl
		}
	}
}

interface Harness {
	engine: AudioEngine
	fake: FakeElement
	revoke: ReturnType<typeof vi.fn>
	resolveSource: ReturnType<typeof vi.fn<(track: QueueTrack, signal: AbortSignal) => Promise<TrackSource>>>
	setNow: (value: number) => void
	events: () => AudioElementEvents
}

// Every engine a test built: disposed after it, so none stays subscribed to the shared stores.
const engines: AudioEngine[] = []

function makeHarness(extra: Partial<AudioEngineDeps> = {}): Harness {
	const fake = makeFakeElement()
	const revoke = vi.fn<(url: string) => void>()
	const resolveSource = vi.fn<(t: QueueTrack, signal: AbortSignal) => Promise<TrackSource>>(t =>
		Promise.resolve(urlSource(`src:${t.uuid}`, released))
	)
	let nowValue = 1_000
	let captured: AudioElementEvents | null = null

	const deps: AudioEngineDeps = {
		createElement: events => {
			captured = events

			return fake.adapter
		},
		resolveSource,
		revokeObjectUrl: revoke,
		now: () => nowValue,
		...extra
	}

	const engine = new AudioEngine(deps)

	engines.push(engine)

	return {
		engine,
		fake,
		revoke,
		resolveSource,
		setNow: value => {
			nowValue = value
		},
		events: () => {
			if (!captured) {
				throw new Error("element not created yet")
			}

			return captured
		}
	}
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
		lastErrorTrack: null
	})
	useMediaVolumeStore.setState({ volume: 1, muted: false })
}

beforeEach(() => {
	released.length = 0
	fakeStore.clear()
	resetStore()
})

afterEach(() => {
	for (const engine of engines.splice(0)) {
		engine.dispose()
	}

	vi.restoreAllMocks()
})

// What the engine logs from here on: each line's message and its fields object, if any.
function captureLog(): { lines: (prefix: string) => string[]; fields: (prefix: string) => Record<string, unknown> | undefined } {
	const calls: unknown[][] = []

	for (const level of ["info", "warn"] as const) {
		vi.spyOn(log, level).mockImplementation((...args: unknown[]) => {
			calls.push(args)
		})
	}

	const matching = (prefix: string) => calls.filter(([, msg]) => typeof msg === "string" && msg.startsWith(prefix))

	return {
		lines: prefix => matching(prefix).map(([, msg]) => String(msg)),
		fields: prefix => matching(prefix)[0]?.[2] as Record<string, unknown> | undefined
	}
}

describe("enqueueAndPlay", () => {
	it("loads the start track and settles to playing", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		expect(h.resolveSource).toHaveBeenCalledTimes(1)
		expect(h.fake.calls.load).toEqual(["src:a"])
		expect(h.fake.calls.play).toBe(1)
		expect(useAudioStore.getState().status).toBe("playing")
		expect(useAudioStore.getState().currentIndex).toBe(0)
	})

	it("settles idle for an empty track list without touching the element", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([], 0)

		expect(h.resolveSource).not.toHaveBeenCalled()
		expect(useAudioStore.getState().status).toBe("idle")
	})
})

describe("source release discipline", () => {
	it("releases the outgoing source on a track switch", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()
		await h.engine.skipNext()
		await flush()

		expect(released).toEqual(["src:a"])
		expect(h.fake.calls.load).toEqual(["src:a", "src:b"])
		expect(useAudioStore.getState().currentIndex).toBe(1)
	})

	it("releases the live source on dispose", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a")], 0)
		await flush()
		h.engine.dispose()

		expect(released).toEqual(["src:a"])
		expect(h.fake.calls.dispose).toBe(1)
	})

	it("releases a source resolved for a load that was superseded meanwhile", async () => {
		const h = makeHarness()
		let finishA: ((source: TrackSource) => void) | undefined

		h.resolveSource.mockImplementation(t =>
			t.uuid === "a"
				? new Promise<TrackSource>(resolve => {
						finishA = resolve
					})
				: Promise.resolve(urlSource(`src:${t.uuid}`, released))
		)

		void h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()
		await h.engine.skipNext()
		await flush()
		finishA?.(urlSource("src:a", released))
		await flush()

		expect(released).toEqual(["src:a"])
		expect(h.fake.calls.load).toEqual(["src:b"])
	})
})

describe("format demotion", () => {
	it("plays a track again through its other route once the browser cannot decode it as it is", async () => {
		const onFormatFailure = vi.fn<(track: QueueTrack, stopped: boolean) => void>()
		const h = makeHarness({ onFormatFailure })
		const demoted: string[] = []

		h.resolveSource.mockImplementation(t =>
			Promise.resolve(
				demoted.includes(t.uuid)
					? urlSource(`decoded:${t.uuid}`, released)
					: {
							...urlSource(`src:${t.uuid}`, released),
							demote: () => {
								demoted.push(t.uuid)
							}
						}
			)
		)

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		// Three minutes in when the browser gives up on the format.
		h.setNow(2_000)
		h.fake.setSample({ currentTimeMs: 180_000, durationMs: 240_000, paused: false, ended: false })
		h.events().onTimeUpdate()

		const atReplay: { seek: number[]; positionMs: number }[] = []

		h.fake.setPlayImpl(() => {
			atReplay.push({ seek: [...h.fake.calls.seek], positionMs: useAudioStore.getState().positionMs })

			return Promise.resolve()
		})
		h.events().onError(() => Promise.resolve(mediaFailureDTO("format")))
		await flush()

		expect(demoted).toEqual(["a"])
		expect(h.fake.calls.load).toEqual(["src:a", "decoded:a"])
		// The fresh source is at the old position before play(): never heard or shown from 0:00 first.
		expect(atReplay).toEqual([{ seek: [180], positionMs: 180_000 }])
		expect(useAudioStore.getState().positionMs).toBe(180_000)
		expect(released).toEqual(["src:a"])
		expect(onFormatFailure).not.toHaveBeenCalled()
		expect(useAudioStore.getState().currentIndex).toBe(0)
		expect(useAudioStore.getState().status).toBe("playing")

		// The decoded route has no other: its format failure skips as before.
		h.events().onError(() => Promise.resolve(mediaFailureDTO("format")))
		await flush()

		expect(onFormatFailure).toHaveBeenCalledOnce()
		expect(useAudioStore.getState().currentIndex).toBe(1)
	})

	it("fails a demoted track once when its other route cannot decode it either, never retrying again", async () => {
		const onFormatFailure = vi.fn<(track: QueueTrack, stopped: boolean) => void>()
		const h = makeHarness({ onFormatFailure })
		const demoted: string[] = []

		h.resolveSource.mockImplementation(t =>
			demoted.includes(t.uuid)
				? Promise.reject(new ErrorWithDTO(mediaFailureDTO("format")))
				: Promise.resolve({
						...urlSource(`src:${t.uuid}`, released),
						demote: () => {
							demoted.push(t.uuid)
						}
					})
		)

		await h.engine.enqueueAndPlay([track("a")], 0)
		await flush()

		h.events().onError(() => Promise.resolve(mediaFailureDTO("format")))
		await flush()

		expect(demoted).toEqual(["a"])
		expect(h.resolveSource).toHaveBeenCalledTimes(2)
		expect(onFormatFailure.mock.calls.map(([failed, stopped]) => [failed.uuid, stopped])).toEqual([["a", true]])
		expect(useAudioStore.getState().status).toBe("paused")
		expect(useAudioStore.getState().lastError?.kind).toBe(MEDIA_FORMAT_UNSUPPORTED)
	})

	it("keeps a paused track paused when it fails as it is, and resumes it through its other route", async () => {
		const h = makeHarness()
		const demoted: string[] = []
		let finish: ((source: TrackSource) => void) | undefined

		h.resolveSource.mockImplementation(t =>
			demoted.includes(t.uuid)
				? Promise.resolve(urlSource(`decoded:${t.uuid}`, released))
				: new Promise<TrackSource>(resolve => {
						finish = resolve
					})
		)

		void h.engine.enqueueAndPlay([track("a")], 0)
		await flush()
		// Paused while the source resolves; the bytes land, then the browser fails on their format.
		h.engine.pause()
		finish?.({
			...urlSource("src:a", released),
			demote: () => {
				demoted.push("a")
			}
		})
		await flush()
		h.events().onError(() => Promise.resolve(mediaFailureDTO("format")))
		await flush()

		expect(demoted).toEqual(["a"])
		expect(h.fake.calls.play).toBe(0)
		expect(h.fake.calls.load).toEqual(["src:a"])
		expect(useAudioStore.getState().status).toBe("paused")
		expect(useAudioStore.getState().lastError).toBeNull()

		h.engine.resume()
		await flush()

		expect(h.fake.calls.load).toEqual(["src:a", "decoded:a"])
		expect(h.fake.calls.play).toBe(1)
		expect(useAudioStore.getState().status).toBe("playing")
	})

	it("demotes nothing for a failure that is not the format's", async () => {
		const h = makeHarness()
		const demote = vi.fn()

		h.resolveSource.mockImplementation(t => Promise.resolve({ ...urlSource(`src:${t.uuid}`, released), demote }))

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		h.events().onError(() => Promise.resolve(mediaFailureDTO("other")))
		await flush()

		expect(demote).not.toHaveBeenCalled()
		expect(useAudioStore.getState().currentIndex).toBe(1)
	})
})

describe("stored copy fallback", () => {
	// A track served from the desktop offline store's copy until it fails as unserved; then through the service worker.
	function storedThenNetwork(h: Harness): { fellBack: string[] } {
		const fellBack: string[] = []

		h.resolveSource.mockImplementation(t =>
			Promise.resolve(
				fellBack.includes(t.uuid)
					? urlSource(`sw:${t.uuid}`, released)
					: {
							...urlSource(`local:${t.uuid}`, released),
							fallback: () => {
								fellBack.push(t.uuid)

								return true
							}
						}
			)
		)

		return { fellBack }
	}

	it("plays a track whose stored copy is not served at its start through the service worker", async () => {
		const h = makeHarness()
		const { fellBack } = storedThenNetwork(h)

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		// The route answered 404 before anything played: position 0, where a broken stream is not retried.
		h.events().onError(() => Promise.resolve(mediaFailureDTO("other")))
		await flush()

		expect(fellBack).toEqual(["a"])
		expect(h.fake.calls.load).toEqual(["local:a", "sw:a"])
		expect(released).toEqual(["local:a"])
		expect(useAudioStore.getState().currentIndex).toBe(0)
		expect(useAudioStore.getState().status).toBe("playing")
		expect(useAudioStore.getState().lastError).toBeNull()
	})

	it("plays on through the service worker from where it stood when the stored copy fails mid-play", async () => {
		const h = makeHarness()

		storedThenNetwork(h)
		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		h.setNow(2_000)
		h.fake.setSample({ currentTimeMs: 90_000, durationMs: 240_000, paused: false, ended: false })
		h.events().onTimeUpdate()
		h.events().onError(() => Promise.resolve(mediaFailureDTO("other")))
		await flush()

		expect(h.fake.calls.load).toEqual(["local:a", "sw:a"])
		expect(h.fake.calls.seek).toEqual([90])
		expect(useAudioStore.getState().currentIndex).toBe(0)

		// The network route has no fallback of its own: its failure is handled as before.
		h.events().onError(() => Promise.resolve(mediaFailureDTO("format")))
		await flush()
		expect(useAudioStore.getState().currentIndex).toBe(1)
	})
})

describe("bounded auto-skip", () => {
	it("settles (paused) at the queue end rather than spinning when every track fails, loop off", async () => {
		const h = makeHarness()

		h.resolveSource.mockRejectedValue(new Error("boom"))

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
		await flush()

		expect(useAudioStore.getState().status).toBe("paused")
		expect(useAudioStore.getState().lastError).not.toBeNull()
	})

	it("stops after one bounded pass under loop all when every track fails", async () => {
		const h = makeHarness()

		useAudioStore.setState({ loopMode: "all" })
		h.resolveSource.mockRejectedValue(new Error("boom"))

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
		await flush()

		expect(useAudioStore.getState().status).toBe("paused")
		expect(useAudioStore.getState().lastError).not.toBeNull()
		// Bounded to a single pass (queueLength + 1 attempts), never unbounded.
		expect(h.resolveSource.mock.calls.length).toBeLessThanOrEqual(4)
	})

	it("reports a track whose format the browser cannot play as skipped, and the last one as stopped", async () => {
		const onFormatFailure = vi.fn<(track: QueueTrack, stopped: boolean) => void>()
		const h = makeHarness({ onFormatFailure })

		h.fake.setPlayImpl(() => Promise.reject(new ErrorWithDTO(mediaFailureDTO("format"))))

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		expect(onFormatFailure.mock.calls.map(([failed, stopped]) => [failed.uuid, stopped])).toEqual([
			["a", false],
			["b", true]
		])
		expect(useAudioStore.getState().status).toBe("paused")
		expect(useAudioStore.getState().lastError?.kind).toBe(MEDIA_FORMAT_UNSUPPORTED)
		expect(useAudioStore.getState().lastErrorTrack?.uuid).toBe("b")
	})

	it("reports an element's format failure once, and keeps other failures off the format notice", async () => {
		const onFormatFailure = vi.fn<(track: QueueTrack, stopped: boolean) => void>()
		const h = makeHarness({ onFormatFailure })

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		h.events().onError(() => Promise.resolve(mediaFailureDTO("format")))
		await flush()

		expect(onFormatFailure).toHaveBeenCalledOnce()
		expect(onFormatFailure.mock.calls[0]?.[0].uuid).toBe("a")
		expect(useAudioStore.getState().currentIndex).toBe(1)

		h.events().onError(() => Promise.resolve(mediaFailureDTO("other")))
		await flush()

		expect(onFormatFailure).toHaveBeenCalledOnce()
	})

	it("ignores an element failure that resolves after the element moved on", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		h.events().onError(() => Promise.resolve(null))
		await flush()

		expect(useAudioStore.getState().lastError).toBeNull()
		expect(useAudioStore.getState().currentIndex).toBe(0)
		expect(useAudioStore.getState().status).toBe("playing")
	})

	it("clears the error and the skip guard when a stopped track resumes in place", async () => {
		const h = makeHarness()

		h.fake.setPlayImpl(() => Promise.reject(new Error("boom")))

		await h.engine.enqueueAndPlay([track("a")], 0)
		await flush()

		expect(useAudioStore.getState().status).toBe("paused")
		expect(useAudioStore.getState().lastError).not.toBeNull()

		h.fake.setPlayImpl(() => Promise.resolve())
		h.engine.resume()
		await flush()

		expect(h.resolveSource).toHaveBeenCalledTimes(1)
		expect(useAudioStore.getState().status).toBe("playing")
		expect(useAudioStore.getState().lastError).toBeNull()

		// A full skip pass again: on a one-track loop the failed track gets its retry instead of stopping at once.
		useAudioStore.setState({ loopMode: "all" })
		h.events().onError(() => Promise.resolve(plainErrorDTO("boom")))
		await flush()

		expect(h.resolveSource).toHaveBeenCalledTimes(2)
		expect(useAudioStore.getState().status).toBe("playing")
	})

	it("resets the skip guard and clears the error on a later success", async () => {
		const h = makeHarness()

		h.resolveSource.mockRejectedValueOnce(new Error("boom"))

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		// a failed → auto-skip to b, which succeeds.
		expect(useAudioStore.getState().status).toBe("playing")
		expect(useAudioStore.getState().currentIndex).toBe(1)
		expect(useAudioStore.getState().lastError).toBeNull()
	})
})

describe("offline failures", () => {
	it("holds paused on the failed track instead of skipping while offline", async () => {
		const h = makeHarness({ isOnline: () => false })

		h.resolveSource.mockRejectedValue(new ErrorWithDTO(mediaFailureDTO("other")))

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
		await flush()

		expect(h.resolveSource).toHaveBeenCalledTimes(1)
		expect(useAudioStore.getState().currentIndex).toBe(0)
		expect(useAudioStore.getState().status).toBe("paused")
		expect(useAudioStore.getState().lastError).not.toBeNull()
	})

	it("keeps the position of a track that fails mid-play and reloads it from there on resume", async () => {
		let online = true
		const h = makeHarness({ isOnline: () => online })

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		h.fake.setSample({ currentTimeMs: 90_000, durationMs: 240_000, paused: false, ended: false })
		online = false
		h.events().onError(() => Promise.resolve(mediaFailureDTO("other")))
		await flush()

		expect(useAudioStore.getState().currentIndex).toBe(0)
		expect(useAudioStore.getState().status).toBe("paused")
		expect(h.resolveSource).toHaveBeenCalledTimes(1)

		online = true
		h.engine.resume()
		await flush()

		expect(h.resolveSource).toHaveBeenCalledTimes(2)
		expect(h.resolveSource.mock.calls[1]?.[0].uuid).toBe("a")
		expect(h.fake.calls.seek).toEqual([90])
		expect(useAudioStore.getState().status).toBe("playing")
	})

	it("skips as before while online", async () => {
		const h = makeHarness({ isOnline: () => true })

		h.resolveSource.mockRejectedValueOnce(new ErrorWithDTO(mediaFailureDTO("other")))

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
		await flush()

		expect(h.resolveSource).toHaveBeenCalledTimes(2)
		expect(useAudioStore.getState().currentIndex).toBe(1)
		expect(useAudioStore.getState().status).toBe("playing")
	})

	it("on WebKit releases a routed element held offline after the idle close and resumes it where it stood", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			useSmoothTransitionsStore.setState({
				prefs: { ...DEFAULT_SMOOTH_TRANSITIONS_PREFS, enabled: true, matchLoudness: false },
				unavailable: null
			})

			let closes = 0
			const output: AudioOutput = {
				unlock: () => undefined,
				usable: true,
				contextSeconds: 0,
				contextState: "running",
				selfSuspended: false,
				routedCount: 0,
				connect: () => null,
				setMaster: () => undefined,
				idle: () => undefined,
				active: () => undefined,
				resume: () => undefined,
				setKeepOpen: () => undefined,
				closeIfUnused: () => {
					closes++
				},
				close: () => undefined,
				onStateChange: () => undefined
			}
			let online = true
			const h = makeHarness({
				isOnline: () => online,
				smoothTransitions: { output, getEdges: () => Promise.resolve(null), webkit: true, inGesture: () => true }
			})

			h.fake.adapter.route = () => ({
				setTrim: () => undefined,
				holdFade: () => undefined,
				scheduleFade: () => undefined,
				whenAudible: () => Promise.resolve(true),
				release: () => undefined
			})

			await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
			await flush()

			h.fake.setSample({ currentTimeMs: 90_000, durationMs: 240_000, paused: false, ended: false })
			online = false
			h.events().onError(() => Promise.resolve(mediaFailureDTO("other")))
			await flush()

			expect(useAudioStore.getState().status).toBe("paused")
			expect(h.fake.calls.dispose).toBe(0)

			vi.advanceTimersByTime(5 * 60_000)

			expect(h.fake.calls.dispose).toBe(1)
			expect(closes).toBe(1)

			online = true
			h.engine.resume()
			await flush()

			expect(h.resolveSource).toHaveBeenCalledTimes(2)
			expect(h.resolveSource.mock.calls[1]?.[0].uuid).toBe("a")
			expect(h.fake.calls.seek).toEqual([90])
			expect(useAudioStore.getState().currentIndex).toBe(0)
		} finally {
			useSmoothTransitionsStore.setState({ prefs: DEFAULT_SMOOTH_TRANSITIONS_PREFS, unavailable: null })
			vi.useRealTimers()
		}
	})

	it("still skips a track whose format the browser cannot play while offline", async () => {
		const h = makeHarness({ isOnline: () => false })

		h.resolveSource.mockRejectedValueOnce(new ErrorWithDTO(mediaFailureDTO("format")))

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		expect(h.resolveSource).toHaveBeenCalledTimes(2)
		expect(useAudioStore.getState().currentIndex).toBe(1)
	})
})

function mediaSessionSpy(): { states: string[]; publisher: NonNullable<AudioEngineDeps["mediaSession"]> } {
	const states: string[] = []

	return {
		states,
		publisher: {
			setMetadata: () => undefined,
			setPlaybackState: state => {
				states.push(state)
			},
			setPositionState: () => undefined
		}
	}
}

describe("the Media Session while another player holds it", () => {
	it("takes it back on resume, pausing that player, so the media keys follow the music again", async () => {
		const owners = new MediaSessionOwners(null)
		const music = owners.create("audio")
		const previewPaused = vi.fn()
		const preview = owners.create("preview")
		const session = mediaSessionSpy()
		const h = makeHarness({ mediaSession: claimOnPlay(session.publisher, music) })

		music.acquire()
		await h.engine.enqueueAndPlay([track("a")], 0)
		await flush()
		h.engine.pause()

		preview.setOnPreempt(previewPaused)
		preview.acquire()
		expect(music.active).toBe(false)

		h.engine.resume()
		await flush()

		expect(music.active).toBe(true)
		expect(previewPaused).toHaveBeenCalledTimes(1)
		expect(session.states.at(-1)).toBe("playing")

		// Already on top: a later play takes nothing from anyone.
		h.engine.pause()
		h.engine.resume()
		await flush()
		expect(previewPaused).toHaveBeenCalledTimes(1)
	})
})

describe("a play() the browser refused", () => {
	it("holds paused on the track instead of skipping it, and plays it in place on the next resume", async () => {
		const session = mediaSessionSpy()
		const h = makeHarness({ mediaSession: session.publisher })

		h.fake.setPlayImpl(() => Promise.reject(new DOMException("needs a gesture", "NotAllowedError")))

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
		await flush()

		expect(h.resolveSource).toHaveBeenCalledTimes(1)
		expect(useAudioStore.getState().currentIndex).toBe(0)
		expect(useAudioStore.getState().status).toBe("paused")
		expect(useAudioStore.getState().lastError).toBeNull()
		expect(session.states.at(-1)).toBe("paused")

		// A lock-screen play.
		h.fake.setPlayImpl(() => Promise.resolve())
		h.engine.resume()
		await flush()

		expect(h.resolveSource).toHaveBeenCalledTimes(1)
		expect(h.fake.calls.play).toBe(2)
		expect(useAudioStore.getState().status).toBe("playing")
		expect(session.states.at(-1)).toBe("playing")
	})

	it("holds again when the resume is refused too", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()
		h.engine.pause()

		h.fake.setPlayImpl(() => Promise.reject(new DOMException("needs a gesture", "NotAllowedError")))
		h.engine.resume()
		await flush()

		expect(useAudioStore.getState().currentIndex).toBe(0)
		expect(useAudioStore.getState().status).toBe("paused")
		expect(useAudioStore.getState().lastError).toBeNull()
	})
})

describe("a stream that broke mid-track", () => {
	// Every source resolved from here is one whose failures are a lost stream while `lost.value` (the service worker
	// reported it gone, or holds it no more).
	function lostSources(h: Harness, lost = { value: true }): { value: boolean } {
		h.resolveSource.mockImplementation(t => Promise.resolve({ ...urlSource(`src:${t.uuid}`, released), lost: () => lost.value }))

		return lost
	}

	// The next `times` plays fail as a lost stream's (each retry's load).
	function failPlays(h: Harness, times = Number.POSITIVE_INFINITY): void {
		let left = times

		h.fake.setPlayImpl(() => (left-- > 0 ? Promise.reject(new ErrorWithDTO(mediaFailureDTO("other"))) : Promise.resolve()))
	}

	// Plays "a" of `uuids` to 90 s, then loses its stream.
	async function breakMidTrack(h: Harness, uuids = ["a", "b"]): Promise<void> {
		lostSources(h)
		await h.engine.enqueueAndPlay(uuids.map(track), 0)
		await flush()

		h.fake.setSample({ currentTimeMs: 90_000, durationMs: 240_000, paused: false, ended: false })
		h.events().onError(() => Promise.resolve(mediaFailureDTO("other")))
		await flush()
	}

	async function advance(ms: number): Promise<void> {
		vi.advanceTimersByTime(ms)
		await flush()
	}

	// Runs out the three retry waits, each failing.
	async function exhaustRetries(): Promise<void> {
		for (const wait of [1_000, 2_000, 4_000]) {
			await advance(wait)
		}
	}

	function resolvedUuids(h: Harness): string[] {
		return h.resolveSource.mock.calls.map(([t]) => t.uuid)
	}

	it("retries three times from its position, 1 s, 2 s and 4 s apart, then holds paused on the track with its error", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const session = mediaSessionSpy()
			const h = makeHarness({ isOnline: () => true, mediaSession: session.publisher })

			await breakMidTrack(h)
			failPlays(h)

			expect(useAudioStore.getState().status).toBe("loading")
			expect(useAudioStore.getState().lastError).toBeNull()

			await advance(999)
			expect(h.resolveSource).toHaveBeenCalledTimes(1)
			await advance(1)
			expect(h.resolveSource).toHaveBeenCalledTimes(2)
			expect(useAudioStore.getState().status).toBe("loading")

			await advance(1_999)
			expect(h.resolveSource).toHaveBeenCalledTimes(2)
			await advance(1)
			expect(h.resolveSource).toHaveBeenCalledTimes(3)

			await advance(3_999)
			expect(h.resolveSource).toHaveBeenCalledTimes(3)
			await advance(1)
			expect(h.resolveSource).toHaveBeenCalledTimes(4)

			// Held: no skip, paused where it stood, the error on the track.
			await advance(60_000)
			expect(resolvedUuids(h)).toEqual(["a", "a", "a", "a"])
			expect(useAudioStore.getState().currentIndex).toBe(0)
			expect(useAudioStore.getState().status).toBe("paused")
			expect(useAudioStore.getState().positionMs).toBe(90_000)
			expect(useAudioStore.getState().lastError?.kind).toBe("MediaPlaybackFailed")
			expect(useAudioStore.getState().lastErrorTrack?.uuid).toBe("a")
			expect(session.states.at(-1)).toBe("paused")

			const skipGuard: unknown = Reflect.get(h.engine, "skipGuard")

			expect(skipGuard).toBe(0)
		} finally {
			vi.useRealTimers()
		}
	})

	it("does not count the same failure reported again during the wait", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const h = makeHarness({ isOnline: () => true })

			await breakMidTrack(h)
			h.events().onError(() => Promise.resolve(mediaFailureDTO("other")))
			await flush()
			await advance(1_000)

			expect(resolvedUuids(h)).toEqual(["a", "a"])
			expect(useAudioStore.getState().status).toBe("playing")
		} finally {
			vi.useRealTimers()
		}
	})

	it("plays on from its position when the second retry succeeds", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const h = makeHarness({ isOnline: () => true })

			await breakMidTrack(h)
			failPlays(h, 1)

			await advance(1_000)
			expect(useAudioStore.getState().status).toBe("loading")

			await advance(2_000)
			expect(resolvedUuids(h)).toEqual(["a", "a", "a"])
			// Each retry loads from where it stood.
			expect(h.fake.calls.seek).toEqual([90, 90])
			expect(useAudioStore.getState().status).toBe("playing")
			expect(useAudioStore.getState().currentIndex).toBe(0)
			expect(useAudioStore.getState().lastError).toBeNull()
		} finally {
			vi.useRealTimers()
		}
	})

	it("counts a break before playback moved on toward the same retries, and starts them anew once it did", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const h = makeHarness({ isOnline: () => true })

			await breakMidTrack(h)
			await advance(1_000)
			expect(useAudioStore.getState().status).toBe("playing")

			// Lost again where it stood, however long after: the second retry, 2 s on.
			h.setNow(100_000)
			h.events().onError(() => Promise.resolve(mediaFailureDTO("other")))
			await flush()
			await advance(1_000)
			expect(h.resolveSource).toHaveBeenCalledTimes(2)
			await advance(1_000)
			expect(h.resolveSource).toHaveBeenCalledTimes(3)
			expect(useAudioStore.getState().status).toBe("playing")

			// Lost once playback moved on: the first retry again, 1 s on.
			h.fake.setSample({ currentTimeMs: 120_000, durationMs: 240_000, paused: false, ended: false })
			h.events().onError(() => Promise.resolve(mediaFailureDTO("other")))
			await flush()
			await advance(1_000)
			expect(h.resolveSource).toHaveBeenCalledTimes(4)
			expect(useAudioStore.getState().status).toBe("playing")
		} finally {
			vi.useRealTimers()
		}
	})

	it("plays a held track again from its position on the next play, and on Try again", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const h = makeHarness({ isOnline: () => true })

			await breakMidTrack(h)
			failPlays(h)
			await exhaustRetries()
			expect(useAudioStore.getState().status).toBe("paused")

			// The play fails too: the user's own try gets its retries again, and holds again.
			h.engine.resume()
			await flush()
			expect(useAudioStore.getState().status).toBe("loading")
			await exhaustRetries()
			expect(useAudioStore.getState().status).toBe("paused")
			expect(resolvedUuids(h)).toEqual(["a", "a", "a", "a", "a", "a", "a", "a"])

			h.fake.setPlayImpl(() => Promise.resolve())
			await h.engine.playCurrent()
			await flush()

			expect(h.fake.calls.seek.every(seconds => seconds === 90)).toBe(true)
			expect(useAudioStore.getState().status).toBe("playing")
			expect(useAudioStore.getState().currentIndex).toBe(0)
			expect(useAudioStore.getState().lastError).toBeNull()
		} finally {
			vi.useRealTimers()
		}
	})

	it("retries a track whose stream was lost before it played, then skips it as a start failure", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const h = makeHarness({ isOnline: () => true })

			lostSources(h)
			// Every load of "a" fails at once, as a restarted worker's 404 does.
			h.fake.setPlayImpl(() =>
				useAudioStore.getState().queue[useAudioStore.getState().currentIndex]?.uuid === "a"
					? Promise.reject(new ErrorWithDTO(mediaFailureDTO("other")))
					: Promise.resolve()
			)
			await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
			await flush()

			expect(useAudioStore.getState().status).toBe("loading")
			await exhaustRetries()

			expect(resolvedUuids(h)).toEqual(["a", "a", "a", "a", "b"])
			expect(useAudioStore.getState().currentIndex).toBe(1)
			expect(useAudioStore.getState().status).toBe("playing")
			expect(h.fake.calls.seek).toEqual([])
		} finally {
			vi.useRealTimers()
		}
	})

	it("plays a track at 0:00 once a retry finds its stream again (a restarted worker)", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const h = makeHarness({ isOnline: () => true })
			let fails = 1

			lostSources(h)
			h.fake.setPlayImpl(() => (fails-- > 0 ? Promise.reject(new ErrorWithDTO(mediaFailureDTO("other"))) : Promise.resolve()))
			await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
			await flush()
			await advance(1_000)

			expect(resolvedUuids(h)).toEqual(["a", "a"])
			expect(useAudioStore.getState().currentIndex).toBe(0)
			expect(useAudioStore.getState().status).toBe("playing")
		} finally {
			vi.useRealTimers()
		}
	})

	it("still skips a track that failed to resolve before it played", async () => {
		const h = makeHarness({ isOnline: () => true })

		h.resolveSource.mockRejectedValueOnce(new ErrorWithDTO(mediaFailureDTO("other")))
		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		expect(resolvedUuids(h)).toEqual(["a", "b"])
		expect(useAudioStore.getState().currentIndex).toBe(1)
	})

	it("still skips a track whose format the browser cannot play, mid-track", async () => {
		const h = makeHarness({ isOnline: () => true })

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		h.fake.setSample({ currentTimeMs: 90_000, durationMs: 240_000, paused: false, ended: false })
		h.events().onError(() => Promise.resolve(mediaFailureDTO("format")))
		await flush()

		expect(resolvedUuids(h)).toEqual(["a", "b"])
		expect(useAudioStore.getState().currentIndex).toBe(1)
	})

	it("holds offline instead when the connection drops during the retries, and resumes once it is back", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			let online = true
			const listeners: ((online: boolean) => void)[] = []
			const h = makeHarness({
				isOnline: () => online,
				subscribeOnline: listener => {
					listeners.push(listener)
				}
			})

			await breakMidTrack(h)
			online = false
			h.resolveSource.mockRejectedValueOnce(new ErrorWithDTO(mediaFailureDTO("other")))
			await advance(1_000)

			expect(useAudioStore.getState().status).toBe("paused")
			expect(useAudioStore.getState().currentIndex).toBe(0)

			online = true

			for (const listener of listeners) {
				listener(true)
			}

			await flush()

			expect(resolvedUuids(h)).toEqual(["a", "a", "a"])
			expect(h.fake.calls.seek).toEqual([90])
			expect(useAudioStore.getState().status).toBe("playing")
		} finally {
			vi.useRealTimers()
		}
	})

	it("loads from where the user seeks during the wait, instead of the retry", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const h = makeHarness({ isOnline: () => true })

			await breakMidTrack(h)
			h.engine.seek(120)
			await flush()

			expect(h.resolveSource).toHaveBeenCalledTimes(2)
			expect(h.fake.calls.seek).toEqual([120])
			expect(useAudioStore.getState().status).toBe("playing")

			await advance(10_000)
			expect(h.resolveSource).toHaveBeenCalledTimes(2)
		} finally {
			vi.useRealTimers()
		}
	})

	it("drops the retry when the user pauses during the wait, and resumes from the position", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const h = makeHarness({ isOnline: () => true })

			await breakMidTrack(h)
			h.engine.pause()
			await advance(10_000)

			expect(h.resolveSource).toHaveBeenCalledTimes(1)
			expect(useAudioStore.getState().status).toBe("paused")
			expect(useAudioStore.getState().lastError).toBeNull()

			h.engine.resume()
			await flush()

			expect(resolvedUuids(h)).toEqual(["a", "a"])
			expect(h.fake.calls.seek).toEqual([90])
			expect(useAudioStore.getState().status).toBe("playing")
		} finally {
			vi.useRealTimers()
		}
	})

	it("moves a held track's position on a seek, and plays from there", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const h = makeHarness({ isOnline: () => true })

			await breakMidTrack(h)
			failPlays(h)
			await exhaustRetries()
			expect(useAudioStore.getState().status).toBe("paused")

			h.engine.seek(30)
			await flush()
			expect(h.resolveSource).toHaveBeenCalledTimes(4)
			expect(useAudioStore.getState().positionMs).toBe(30_000)

			h.fake.setPlayImpl(() => Promise.resolve())
			h.engine.resume()
			await flush()

			expect(h.fake.calls.seek.at(-1)).toBe(30)
			expect(useAudioStore.getState().status).toBe("playing")
		} finally {
			vi.useRealTimers()
		}
	})

	it("skips at once a failure that is not a lost stream: a broken or deleted file, mid-track or at 0:00", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const h = makeHarness({ isOnline: () => true })

			lostSources(h, { value: false })
			await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
			await flush()

			h.fake.setSample({ currentTimeMs: 90_000, durationMs: 240_000, paused: false, ended: false })
			h.events().onError(() => Promise.resolve(mediaFailureDTO("other")))
			await flush()

			expect(resolvedUuids(h)).toEqual(["a", "b"])
			expect(useAudioStore.getState().currentIndex).toBe(1)

			h.fake.setSample({ currentTimeMs: 0, durationMs: 240_000, paused: false, ended: false })
			h.events().onError(() => Promise.resolve(mediaFailureDTO("other")))
			await flush()

			expect(resolvedUuids(h)).toEqual(["a", "b", "c"])
			await advance(10_000)
			expect(resolvedUuids(h)).toEqual(["a", "b", "c"])
		} finally {
			vi.useRealTimers()
		}
	})

	it("skips once the retries fail while the page is hidden, so the queue plays on, and holds while it is visible", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			let hidden = true
			const h = makeHarness({ isOnline: () => true, isHidden: () => hidden })
			const captured = captureLog()

			await breakMidTrack(h, ["a", "b", "c"])
			failPlays(h)
			await exhaustRetries()

			expect(useAudioStore.getState().currentIndex).toBe(1)
			expect(useAudioStore.getState().lastErrorTrack?.uuid).toBe("a")
			expect(captured.lines("the stream did not come back, skipping as the page is hidden")).toHaveLength(1)
			expect(Reflect.get(h.engine, "skipGuard") as unknown).toBe(1)

			// Visible: the next lost stream holds.
			hidden = false
			h.fake.setPlayImpl(() => Promise.resolve())
			await advance(0)
			h.fake.setSample({ currentTimeMs: 50_000, durationMs: 240_000, paused: false, ended: false })
			h.events().onError(() => Promise.resolve(mediaFailureDTO("other")))
			await flush()
			failPlays(h)
			await exhaustRetries()

			expect(useAudioStore.getState().currentIndex).toBe(1)
			expect(useAudioStore.getState().status).toBe("paused")
			expect(captured.lines("the stream did not come back, holding on the track")).toHaveLength(1)
		} finally {
			vi.useRealTimers()
		}
	})

	it("logs each retry and the hold", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const h = makeHarness({ isOnline: () => true })
			const captured = captureLog()

			await breakMidTrack(h)
			failPlays(h)
			await exhaustRetries()

			expect(captured.lines("the stream was lost, retrying from its position")).toHaveLength(3)
			expect(captured.fields("the stream was lost, retrying from its position")).toEqual({
				uuid: "a",
				positionMs: 90_000,
				attempt: 1,
				delayMs: 1_000
			})
			expect(captured.fields("the stream did not come back, holding on the track")).toEqual({
				uuid: "a",
				positionMs: 90_000,
				retries: 3
			})
			expect(captured.fields("playback failed")).toMatchObject({ lostStream: true, positionMs: 90_000 })
		} finally {
			vi.useRealTimers()
		}
	})

	it("moves the lock screen's position with a seek on a held track", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const positions: number[] = []
			const h = makeHarness({
				isOnline: () => true,
				mediaSession: {
					setMetadata: () => undefined,
					setPlaybackState: () => undefined,
					setPositionState: sample => {
						positions.push(sample.currentTimeMs)
					}
				}
			})

			await breakMidTrack(h)
			failPlays(h)
			await exhaustRetries()
			positions.length = 0

			h.engine.seek(30)

			expect(positions).toEqual([30_000])
		} finally {
			vi.useRealTimers()
		}
	})

	it("drops the retry when the user skips during the wait", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const h = makeHarness()

			lostSources(h)
			await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
			await flush()

			h.fake.setSample({ currentTimeMs: 30_000, durationMs: 240_000, paused: false, ended: false })
			h.events().onError(() => Promise.resolve(mediaFailureDTO("other")))
			await flush()
			await h.engine.skipNext()
			await flush()
			vi.advanceTimersByTime(1_000)
			await flush()

			expect(h.resolveSource.mock.calls.map(([t]) => t.uuid)).toEqual(["a", "b"])
			expect(useAudioStore.getState().currentIndex).toBe(1)
		} finally {
			vi.useRealTimers()
		}
	})
})

describe("the field log", () => {
	it("logs a scrub as one seek, from where it started to where it ended, once the position is left alone", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const h = makeHarness()

			await h.engine.enqueueAndPlay([track("a")], 0)
			await flush()
			h.fake.setSample({ currentTimeMs: 12_000, durationMs: 240_000, paused: false, ended: false })

			const captured = captureLog()

			h.engine.seek(20)
			vi.advanceTimersByTime(300)
			h.engine.seek(40.5)
			vi.advanceTimersByTime(499)
			expect(captured.lines("seek")).toEqual([])

			vi.advanceTimersByTime(1)
			expect(captured.lines("seek")).toEqual(["seek uuid=a fromMs=12000 toMs=40500"])
		} finally {
			vi.useRealTimers()
		}
	})

	it("logs a pending seek at once when the track changes, and drops it on dispose", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const h = makeHarness()

			await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
			await flush()

			const captured = captureLog()

			h.engine.seek(20)
			useAudioStore.setState({ currentIndex: 1 })
			h.engine.seek(5)

			expect(captured.lines("seek")).toEqual(["seek uuid=a fromMs=0 toMs=20000"])

			h.engine.dispose()
			vi.advanceTimersByTime(1_000)
			expect(captured.lines("seek")).toEqual(["seek uuid=a fromMs=0 toMs=20000"])
		} finally {
			vi.useRealTimers()
		}
	})

	it("describes only the element that holds the failed track: a failure to resolve logs no element state", async () => {
		const h = makeHarness({ isOnline: () => true })

		h.fake.adapter.diagnostics = () => ({ code: 2, message: "x", networkState: 2, readyState: 4, currentTimeMs: 0, buffered: "" })
		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		const captured = captureLog()

		h.resolveSource.mockRejectedValueOnce(new ErrorWithDTO(mediaFailureDTO("other")))
		await h.engine.skipNext()
		await flush()

		const fields = captured.fields("playback failed")

		expect(fields).toMatchObject({ uuid: "b", lostStream: false })
		expect(fields).not.toHaveProperty("positionMs")
		expect(fields).not.toHaveProperty("mediaCode")
		expect(fields).not.toHaveProperty("readyState")
	})

	it("logs each track's start with its route and position", async () => {
		const h = makeHarness()
		const captured = captureLog()

		await h.engine.enqueueAndPlay([track("a")], 0)
		await flush()

		expect(captured.lines("track started")).toEqual(["track started uuid=a route=direct startMs=0"])
	})

	describe("stall log", () => {
		async function playing(): Promise<{ h: Harness; captured: ReturnType<typeof captureLog> }> {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

			const h = makeHarness()

			h.fake.adapter.diagnostics = () => ({
				code: null,
				message: "",
				networkState: 2,
				readyState: 1,
				currentTimeMs: 0,
				buffered: "0.00-1.50"
			})
			await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
			await flush()
			h.fake.setSample({ currentTimeMs: 0, durationMs: 240_000, paused: false, ended: false })

			return { h, captured: captureLog() }
		}

		afterEach(() => {
			vi.useRealTimers()
		})

		it("logs nothing for a cold start's wait that ends in playing", async () => {
			const { h, captured } = await playing()

			h.events().onMediaEvent?.("waiting")
			vi.advanceTimersByTime(STALL_LOG_MS - 1)
			h.events().onMediaEvent?.("playing")
			vi.advanceTimersByTime(STALL_LOG_MS)

			expect(captured.lines("media stalled")).toEqual([])
		})

		it("logs nothing for a wait the position moves past", async () => {
			const { h, captured } = await playing()

			h.events().onMediaEvent?.("waiting")
			h.fake.setSample({ currentTimeMs: 250, durationMs: 240_000, paused: false, ended: false })
			h.events().onTimeUpdate()
			vi.advanceTimersByTime(STALL_LOG_MS)

			expect(captured.lines("media stalled")).toEqual([])
		})

		it("logs a stall past its threshold once, with the events seen and the element's states, and a later one again", async () => {
			const { h, captured } = await playing()

			h.events().onMediaEvent?.("suspend")
			h.events().onMediaEvent?.("waiting")
			h.events().onMediaEvent?.("stalled")
			h.events().onMediaEvent?.("suspend")
			vi.advanceTimersByTime(STALL_LOG_MS)
			h.events().onMediaEvent?.("waiting")
			vi.advanceTimersByTime(STALL_LOG_MS)

			expect(captured.lines("media stalled")).toHaveLength(1)
			expect(captured.fields("media stalled")).toMatchObject({
				events: "waiting stalled suspend",
				uuid: "a",
				networkState: 2,
				readyState: 1,
				currentTimeMs: 0,
				buffered: "0.00-1.50"
			})

			h.events().onMediaEvent?.("playing")
			h.events().onMediaEvent?.("waiting")
			vi.advanceTimersByTime(STALL_LOG_MS)

			expect(captured.lines("media stalled")).toHaveLength(2)
		})

		it("logs nothing for a stalled fetch of a paused element", async () => {
			const { h, captured } = await playing()

			h.fake.setSample({ currentTimeMs: 0, durationMs: 240_000, paused: true, ended: false })
			h.events().onMediaEvent?.("stalled")
			vi.advanceTimersByTime(STALL_LOG_MS)

			expect(captured.lines("media stalled")).toEqual([])
		})

		it("drops a stall when the track changes", async () => {
			const { h, captured } = await playing()

			h.events().onMediaEvent?.("waiting")
			await h.engine.skipNext()
			await flush()
			vi.advanceTimersByTime(STALL_LOG_MS)

			expect(captured.lines("media stalled")).toEqual([])
		})
	})

	it("logs a failure with the element's error, its states and the classification, the message redacted", async () => {
		const h = makeHarness({ isOnline: () => true })

		h.fake.adapter.diagnostics = () => ({
			code: 2,
			message: "PIPELINE_ERROR_NETWORK: fetch https://app.test/sw/download/0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d failed",
			networkState: 2,
			readyState: 1,
			currentTimeMs: 1500,
			buffered: "0.00-2.00"
		})

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		const captured = captureLog()

		h.events().onError(() => Promise.resolve(mediaFailureDTO("other")))
		await flush()

		const fields = captured.fields("playback failed")

		expect(fields).toMatchObject({
			error: "MediaPlaybackFailed: media playback failed",
			classified: "other",
			status: "playing",
			online: true,
			uuid: "a",
			mediaCode: 2,
			networkState: 2,
			readyState: 1
		})
		expect(fields?.["mediaMessage"]).toContain("PIPELINE_ERROR_NETWORK")
		expect(fields?.["mediaMessage"]).not.toContain("0a1b2c3d")
		expect(fields?.["mediaMessage"]).not.toContain("app.test")
	})
})

describe("connectivity returning", () => {
	it("resumes a track held offline from where it stood once the connection is back", async () => {
		let online = true
		const listeners: ((online: boolean) => void)[] = []
		const h = makeHarness({
			isOnline: () => online,
			subscribeOnline: listener => {
				listeners.push(listener)
			}
		})

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		h.fake.setSample({ currentTimeMs: 90_000, durationMs: 240_000, paused: false, ended: false })
		online = false
		h.events().onError(() => Promise.resolve(mediaFailureDTO("other")))
		await flush()

		expect(useAudioStore.getState().status).toBe("paused")

		online = true

		for (const listener of listeners) {
			listener(true)
		}

		await flush()

		expect(h.resolveSource).toHaveBeenCalledTimes(2)
		expect(h.resolveSource.mock.calls[1]?.[0].uuid).toBe("a")
		expect(h.fake.calls.seek).toEqual([90])
		expect(useAudioStore.getState().status).toBe("playing")
	})

	it("leaves a track the user paused alone", async () => {
		const listeners: ((online: boolean) => void)[] = []
		const h = makeHarness({
			subscribeOnline: listener => {
				listeners.push(listener)
			}
		})

		await h.engine.enqueueAndPlay([track("a")], 0)
		await flush()
		h.engine.pause()

		for (const listener of listeners) {
			listener(true)
		}

		await flush()

		expect(h.fake.calls.play).toBe(1)
		expect(useAudioStore.getState().status).toBe("paused")
	})
})

describe("a pause the engine did not make", () => {
	it("settles the transport and the Media Session to paused", async () => {
		const session = mediaSessionSpy()
		const h = makeHarness({ mediaSession: session.publisher })

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		h.fake.setSample({ currentTimeMs: 10_000, durationMs: 240_000, paused: true, ended: false })
		h.events().onPause()

		expect(useAudioStore.getState().status).toBe("paused")
		expect(session.states.at(-1)).toBe("paused")

		h.engine.resume()
		await flush()

		expect(useAudioStore.getState().status).toBe("playing")
		expect(useAudioStore.getState().currentIndex).toBe(0)
	})

	it("ignores the element's pause event while it still plays", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a")], 0)
		await flush()

		h.fake.setSample({ currentTimeMs: 10_000, durationMs: 240_000, paused: false, ended: false })
		h.events().onPause()

		expect(useAudioStore.getState().status).toBe("playing")
	})
})

describe("handleTrackEnd", () => {
	it("advances to the next track on a natural end", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()
		h.events().onEnded()
		await flush()

		expect(useAudioStore.getState().currentIndex).toBe(1)
		expect(h.fake.calls.load).toEqual(["src:a", "src:b"])
	})

	it("settles at the end of the queue with looping off", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a")], 0)
		await flush()
		h.events().onEnded()
		await flush()

		expect(useAudioStore.getState().status).toBe("paused")
		expect(useAudioStore.getState().currentIndex).toBe(0)
	})

	// Firefox and WebKit fire `ended` for a paused element sought to its end.
	it.each(["off", "one"] as const)("stays paused on the track when a paused seek reaches its end, loop %s", async loopMode => {
		const h = makeHarness()

		useAudioStore.setState({ loopMode })

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()
		h.engine.pause()
		h.engine.seek(200)
		h.fake.setSample({ currentTimeMs: 200_000, durationMs: 200_000, paused: true, ended: true })
		h.events().onEnded()
		await flush()

		expect(useAudioStore.getState().currentIndex).toBe(0)
		expect(useAudioStore.getState().status).toBe("paused")
		expect(h.fake.calls.load).toEqual(["src:a"])
		expect(h.fake.calls.play).toBe(1)
	})

	it("advances when the track ends before its play() settled", async () => {
		const h = makeHarness()

		h.fake.setPlayImpl(() => new Promise<void>(() => undefined))

		void h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		expect(useAudioStore.getState().status).toBe("loading")

		h.events().onEnded()
		await flush()

		expect(useAudioStore.getState().currentIndex).toBe(1)
	})

	it("replays the same track under loop one without re-resolving or reloading it", async () => {
		const h = makeHarness()

		useAudioStore.setState({ loopMode: "one" })

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()
		h.events().onEnded()
		await flush()

		expect(useAudioStore.getState().currentIndex).toBe(0)
		// A reload would re-download and re-decrypt the whole file on every lap.
		expect(h.resolveSource).toHaveBeenCalledTimes(1)
		expect(h.fake.calls.load).toEqual(["src:a"])
		expect(h.fake.calls.seek).toContain(0)
		expect(h.fake.calls.play).toBe(2)
		expect(useAudioStore.getState().status).toBe("playing")
	})

	it("ignores the previous track's end, position and duration while the picked track loads", async () => {
		const h = makeHarness()
		let release: ((source: TrackSource) => void) | undefined

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c"), track("d")], 0)
		await flush()

		h.resolveSource.mockImplementationOnce(
			() =>
				new Promise<TrackSource>(resolve => {
					release = resolve
				})
		)

		void h.engine.playIndex(2)
		await flush()

		expect(useAudioStore.getState().currentIndex).toBe(2)

		// Track a, still on the element, reaches its end while c resolves.
		h.setNow(5_000)
		h.fake.setSample({ currentTimeMs: 59_900, durationMs: 60_000, paused: false, ended: false })
		h.events().onTimeUpdate()
		h.events().onDurationChange()
		h.events().onEnded()
		await flush()

		expect(useAudioStore.getState().currentIndex).toBe(2)
		expect(useAudioStore.getState().positionMs).toBe(0)
		expect(useAudioStore.getState().durationMs).toBe(0)
		expect(h.resolveSource).toHaveBeenCalledTimes(2)

		release?.(urlSource("src:c", released))
		await flush()

		expect(h.fake.calls.load).toEqual(["src:a", "src:c"])
		expect(useAudioStore.getState().currentIndex).toBe(2)
		expect(useAudioStore.getState().status).toBe("playing")
	})

	it("does not reconcile the previous track's sample on a return to the tab while the picked track loads", async () => {
		const page = Object.assign(new EventTarget(), { visibilityState: "visible" })

		vi.stubGlobal("document", page)

		try {
			const h = makeHarness()

			h.engine.bindLifecycle()

			await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
			await flush()

			h.resolveSource.mockImplementationOnce(() => new Promise<TrackSource>(() => undefined))

			void h.engine.playIndex(2)
			await flush()

			// Track a, still on the element, ended while the tab was hidden.
			h.fake.setSample({ currentTimeMs: 60_000, durationMs: 60_000, paused: true, ended: true })
			page.dispatchEvent(new Event("visibilitychange"))
			await flush()

			expect(useAudioStore.getState().currentIndex).toBe(2)
			expect(useAudioStore.getState().positionMs).toBe(0)
			expect(useAudioStore.getState().durationMs).toBe(0)
			expect(useAudioStore.getState().status).toBe("loading")
			expect(h.resolveSource).toHaveBeenCalledTimes(2)
		} finally {
			vi.unstubAllGlobals()
		}
	})

	it("cold-loads the loop-one track when the element does not hold it", async () => {
		const h = makeHarness()

		useAudioStore.setState({ loopMode: "one", queue: [track("a")], currentIndex: 0 })

		await h.engine.handleTrackEnd()
		await flush()

		expect(h.resolveSource).toHaveBeenCalledTimes(1)
		expect(h.fake.calls.load).toEqual(["src:a"])
	})
})

describe("transport", () => {
	it("pause + resume flips status via the element", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a")], 0)
		await flush()

		h.engine.pause()
		expect(useAudioStore.getState().status).toBe("paused")

		h.engine.resume()
		await flush()
		expect(useAudioStore.getState().status).toBe("playing")
	})

	it("pause during a track load lands the bytes on the element without ever starting playback", async () => {
		const h = makeHarness()
		let release: ((source: TrackSource) => void) | undefined

		h.resolveSource.mockImplementationOnce(
			() =>
				new Promise<TrackSource>(resolve => {
					release = resolve
				})
		)

		void h.engine.enqueueAndPlay([track("a")], 0)
		await flush()
		expect(useAudioStore.getState().status).toBe("loading")

		h.engine.pause()
		expect(useAudioStore.getState().status).toBe("paused")

		release?.(urlSource("src:a", released))
		await flush()

		expect(useAudioStore.getState().status).toBe("paused")
		expect(h.fake.calls.play).toBe(0)
		// The bytes are already downloaded and decrypted — leaving them on the element is what gives the
		// paused track its duration (a scrubber the user can drag) instead of a dead 0:00 transport.
		expect(h.fake.calls.load).toEqual(["src:a"])
		expect(released).toEqual([])
	})

	it("resume after a pause mid-load replays the loaded track instead of re-resolving it", async () => {
		const h = makeHarness()
		let release: ((source: TrackSource) => void) | undefined

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		h.resolveSource.mockImplementationOnce(
			() =>
				new Promise<TrackSource>(resolve => {
					release = resolve
				})
		)

		void h.engine.skipNext()
		await flush()

		h.engine.pause()
		release?.(urlSource("src:b", released))
		await flush()

		expect(h.fake.calls.load).toEqual(["src:a", "src:b"])
		expect(h.fake.calls.play).toBe(1)

		h.engine.resume()
		await flush()

		expect(h.resolveSource).toHaveBeenCalledTimes(2)
		expect(h.fake.calls.load).toEqual(["src:a", "src:b"])
		expect(h.fake.calls.play).toBe(2)
		expect(useAudioStore.getState().currentIndex).toBe(1)
		expect(useAudioStore.getState().status).toBe("playing")
	})

	it("a resolve failure after a pause stays silent instead of auto-skipping", async () => {
		const h = makeHarness()
		let rejectResolve: ((error: unknown) => void) | undefined

		h.resolveSource.mockImplementationOnce(
			() =>
				new Promise<TrackSource>((_, reject) => {
					rejectResolve = reject
				})
		)

		void h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		h.engine.pause()
		rejectResolve?.(new Error("boom"))
		await flush()

		// The retry when the user asks for audio again is what surfaces it.
		expect(useAudioStore.getState().lastError).toBeNull()
		expect(useAudioStore.getState().currentIndex).toBe(0)
		expect(useAudioStore.getState().status).toBe("paused")
		expect(h.fake.calls.play).toBe(0)
	})

	it("an element error while paused surfaces it without advancing the queue", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		h.engine.pause()
		h.events().onError(() => Promise.resolve(mediaFailureDTO("other")))
		await flush()

		expect(useAudioStore.getState().lastError).not.toBeNull()
		expect(useAudioStore.getState().currentIndex).toBe(0)
		expect(useAudioStore.getState().status).toBe("paused")
		expect(h.fake.calls.load).toEqual(["src:a"])
	})

	it("pause right after resume neither surfaces an error nor auto-skips", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()
		h.engine.pause()

		let rejectPlay: ((error: unknown) => void) | undefined

		h.fake.setPlayImpl(
			() =>
				new Promise<void>((_, reject) => {
					rejectPlay = reject
				})
		)

		h.engine.resume()
		h.engine.pause()
		rejectPlay?.(new DOMException("interrupted by pause", "AbortError"))
		await flush()

		expect(useAudioStore.getState().status).toBe("paused")
		expect(useAudioStore.getState().currentIndex).toBe(0)
		expect(useAudioStore.getState().lastError).toBeNull()
	})

	it("pause while play() is in flight neither surfaces an error nor auto-skips", async () => {
		const h = makeHarness()
		let rejectPlay: ((error: unknown) => void) | undefined

		h.fake.setPlayImpl(
			() =>
				new Promise<void>((_, reject) => {
					rejectPlay = reject
				})
		)

		void h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		h.engine.pause()
		// A real media element rejects the pending play() with AbortError when it is paused mid-flight.
		rejectPlay?.(new DOMException("interrupted by pause", "AbortError"))
		await flush()

		expect(useAudioStore.getState().status).toBe("paused")
		expect(useAudioStore.getState().currentIndex).toBe(0)
		expect(useAudioStore.getState().lastError).toBeNull()
	})

	it("toggle during a load pauses, and the later resume plays the intended track", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		let release: ((source: TrackSource) => void) | undefined

		h.resolveSource.mockImplementationOnce(
			() =>
				new Promise<TrackSource>(resolve => {
					release = resolve
				})
		)

		void h.engine.skipNext()
		await flush()
		expect(useAudioStore.getState().status).toBe("loading")

		h.engine.toggle()
		expect(useAudioStore.getState().status).toBe("paused")
		// The element still holds track a — resuming it here would audibly restart the previous track.
		expect(h.fake.calls.play).toBe(1)

		release?.(urlSource("src:b", released))
		await flush()
		expect(useAudioStore.getState().status).toBe("paused")

		h.engine.resume()
		await flush()

		expect(h.fake.calls.load).toEqual(["src:a", "src:b"])
		expect(useAudioStore.getState().currentIndex).toBe(1)
		expect(useAudioStore.getState().status).toBe("playing")
	})

	it("removing the current track while paused loads the next one without starting it", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
		await flush()
		h.setNow(2_000)
		h.fake.setSample({ currentTimeMs: 30_000, durationMs: 60_000, paused: false, ended: false })
		h.events().onTimeUpdate()
		h.engine.pause()

		await h.engine.removeAt(0)
		await flush()

		const state = useAudioStore.getState()

		expect(h.fake.calls.play).toBe(1)
		expect(h.fake.calls.load).toEqual(["src:a", "src:b"])
		expect(state.status).toBe("paused")
		expect(state.queue[state.currentIndex]?.uuid).toBe("b")
		expect(state.positionMs).toBe(0)

		h.engine.resume()
		await flush()

		expect(h.resolveSource).toHaveBeenCalledTimes(2)
		expect(h.fake.calls.play).toBe(2)
		expect(useAudioStore.getState().status).toBe("playing")
	})

	it("seek writes the position in ms and moves the element", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a")], 0)
		await flush()

		h.engine.seek(12)

		expect(h.fake.calls.seek).toContain(12)
		expect(useAudioStore.getState().positionMs).toBe(12_000)
	})

	it("seeks the picked track, not the one still on the element, while it loads", async () => {
		const h = makeHarness()
		let release: ((source: TrackSource) => void) | undefined

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
		await flush()
		h.resolveSource.mockImplementationOnce(
			() =>
				new Promise<TrackSource>(resolve => {
					release = resolve
				})
		)
		void h.engine.playIndex(2)
		await flush()
		h.engine.seek(10)

		expect(h.fake.calls.seek).toEqual([])
		expect(useAudioStore.getState().positionMs).toBe(10_000)

		release?.(urlSource("src:c", released))
		await flush()

		expect(h.fake.calls.load).toEqual(["src:a", "src:c"])
		expect(h.fake.calls.seek).toEqual([10])
		expect(useAudioStore.getState().status).toBe("playing")
	})

	describe("while the track the element already holds loads again", () => {
		// Track "a" plays at 5 s; `reload` starts its next load, which `finish` or `fail` settles.
		async function reloading(reload: (h: Harness) => void) {
			const h = makeHarness()
			const pending: { finish: () => void; fail: () => void } = { finish: () => undefined, fail: () => undefined }

			h.resolveSource.mockImplementationOnce(t =>
				Promise.resolve({ ...urlSource(`src:${t.uuid}`, released), demote: () => undefined })
			)
			await h.engine.enqueueAndPlay([track("a")], 0)
			await flush()
			h.fake.setSample({ currentTimeMs: 5_000, durationMs: 200_000, paused: false, ended: false })
			h.setNow(2_000)
			h.events().onTimeUpdate()
			h.resolveSource.mockImplementationOnce(
				() =>
					new Promise<TrackSource>((resolve, reject) => {
						pending.finish = () => {
							resolve(urlSource("again:a", released))
						}
						pending.fail = () => {
							reject(new ErrorWithDTO(plainErrorDTO("gone", "FileNotFound")))
						}
					})
			)
			reload(h)
			await flush()

			return { h, pending }
		}

		function pickAgain(h: Harness): void {
			void h.engine.playIndex(0)
		}

		it.each([
			{ name: "picked again", reload: pickAgain },
			{
				name: "failed on its format",
				reload: (h: Harness) => {
					h.events().onError(() => Promise.resolve(mediaFailureDTO("format")))
				}
			}
		])("a seek sets where the new source starts it ($name)", async ({ reload }) => {
			const { h, pending } = await reloading(reload)

			h.engine.seek(60)
			// The old source plays on meanwhile.
			h.setNow(3_000)
			h.events().onTimeUpdate()

			expect(h.fake.calls.seek).toEqual([])
			expect(useAudioStore.getState().positionMs).toBe(60_000)

			pending.finish()
			await flush()

			expect(h.fake.calls.load).toEqual(["src:a", "again:a"])
			expect(h.fake.calls.seek).toEqual([60])
			expect(useAudioStore.getState().status).toBe("playing")
		})

		it("a pause and a resume load it once more instead of playing the old source", async () => {
			const { h, pending } = await reloading(pickAgain)

			h.engine.seek(60)
			h.engine.pause()
			h.engine.resume()
			await flush()
			pending.finish()
			await flush()

			expect(h.fake.calls.load).toEqual(["src:a", "src:a"])
			expect(h.fake.calls.seek).toEqual([60])
			expect(useAudioStore.getState().status).toBe("playing")
		})

		it("a load that fails stops at the start, which the next play starts from", async () => {
			const { h, pending } = await reloading(pickAgain)

			h.engine.seek(60)
			pending.fail()
			await flush()

			expect(useAudioStore.getState().status).toBe("paused")
			expect(useAudioStore.getState().positionMs).toBe(0)

			h.engine.resume()
			await flush()

			expect(h.fake.calls.load).toEqual(["src:a", "src:a"])
			expect(h.fake.calls.seek).toEqual([])
			expect(useAudioStore.getState().status).toBe("playing")
		})
	})

	it.each([
		{ from: 0, picked: 3, expected: 2 },
		// Nowhere to step back to: the picked track goes on loading from 0:00.
		{ from: 3, picked: 0, expected: 0 }
	])("skipPrevious while track $picked loads goes to $expected and leaves the old track alone", async ({ from, picked, expected }) => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c"), track("d")], from)
		await flush()
		h.fake.setSample({ currentTimeMs: 120_000, durationMs: 200_000, paused: false, ended: false })
		h.resolveSource.mockImplementation(() => new Promise<TrackSource>(() => undefined))
		void h.engine.playIndex(picked)
		await flush()
		void h.engine.skipPrevious()
		await flush()

		expect(useAudioStore.getState().currentIndex).toBe(expected)
		expect(useAudioStore.getState().positionMs).toBe(0)
		expect(h.fake.calls.seek).toEqual([])
	})

	it("stops at the start of the last track on Next, and plays from there", async () => {
		const setPositionState = vi.fn<(sample: ElementSample) => void>()
		const h = makeHarness({ mediaSession: { setMetadata: () => undefined, setPlaybackState: () => undefined, setPositionState } })

		await h.engine.enqueueAndPlay([track("a")], 0)
		await flush()

		const sought: number[] = []

		h.fake.adapter.seek = seconds => {
			sought.push(seconds)
			h.fake.setSample({ currentTimeMs: seconds * 1000, durationMs: 200_000, paused: true, ended: false })
		}
		h.setNow(2_000)
		h.fake.setSample({ currentTimeMs: 120_000, durationMs: 200_000, paused: false, ended: false })
		h.events().onTimeUpdate()

		await h.engine.skipNext()

		expect(sought).toEqual([0])
		expect(setPositionState).toHaveBeenLastCalledWith({ currentTimeMs: 0, durationMs: 200_000, paused: true, ended: false })

		// The pause's own timeupdate lands after the stop.
		h.setNow(3_000)
		h.events().onTimeUpdate()

		expect(useAudioStore.getState().status).toBe("paused")
		expect(useAudioStore.getState().positionMs).toBe(0)

		h.engine.resume()
		await flush()

		expect(sought).toEqual([0])
		expect(useAudioStore.getState().status).toBe("playing")
	})

	it("forgets a held track's position on Next at the queue end, which shows 0:00", async () => {
		let online = true
		const h = makeHarness({ isOnline: () => online })

		await h.engine.enqueueAndPlay([track("a")], 0)
		await flush()
		h.fake.setSample({ currentTimeMs: 90_000, durationMs: 200_000, paused: false, ended: false })
		online = false
		h.events().onError(() => Promise.resolve(mediaFailureDTO("other")))
		await flush()
		online = true
		await h.engine.skipNext()

		expect(useAudioStore.getState().positionMs).toBe(0)

		h.engine.resume()
		await flush()

		expect(h.fake.calls.load).toEqual(["src:a", "src:a"])
		expect(h.fake.calls.seek).toEqual([])
	})

	it("starts a track left while held on a failure at 0:00 when it is picked again", async () => {
		let online = true
		const warms: FakeElement[] = []
		const h = makeHarness({
			isOnline: () => online,
			createPrefetchElement: () => {
				const warm = makeFakeElement()

				warms.push(warm)

				return warm.adapter
			}
		})

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 0)
		await flush()
		h.fake.setSample({ currentTimeMs: 60_000, durationMs: 200_000, paused: false, ended: false })
		online = false
		h.events().onError(() => Promise.resolve(mediaFailureDTO("other")))
		await flush()
		online = true

		// The next track is warm: no cold load consumes the kept position.
		await h.engine.skipNext()
		await flush()

		expect(useAudioStore.getState().currentIndex).toBe(1)

		await h.engine.skipPrevious()
		await flush()

		expect(useAudioStore.getState().currentIndex).toBe(0)
		expect(warms[0]?.calls.load).toEqual(["src:b", "src:a"])
		expect(warms[0]?.calls.seek).toEqual([])
	})

	it("skipPrevious restarts the current track when past the threshold", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b")], 1)
		await flush()
		h.fake.setSample({ currentTimeMs: 8_000, durationMs: 200_000, paused: false, ended: false })

		await h.engine.skipPrevious()
		await flush()

		// Past 3s → restart, not a step back.
		expect(useAudioStore.getState().currentIndex).toBe(1)
		expect(h.fake.calls.seek).toContain(0)
	})
})

describe("position throttle", () => {
	it("coalesces rapid timeupdate ticks to the throttle cadence", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a")], 0)
		await flush()

		h.setNow(2_000)
		h.fake.setSample({ currentTimeMs: 1_000, durationMs: 200_000, paused: false, ended: false })
		h.events().onTimeUpdate()
		expect(useAudioStore.getState().positionMs).toBe(1_000)

		// Within the throttle window — ignored.
		h.setNow(2_100)
		h.fake.setSample({ currentTimeMs: 2_000, durationMs: 200_000, paused: false, ended: false })
		h.events().onTimeUpdate()
		expect(useAudioStore.getState().positionMs).toBe(1_000)

		// Past the window — written.
		h.setNow(2_400)
		h.fake.setSample({ currentTimeMs: 3_000, durationMs: 200_000, paused: false, ended: false })
		h.events().onTimeUpdate()
		expect(useAudioStore.getState().positionMs).toBe(3_000)
	})
})

describe("duration", () => {
	// WebKit's GStreamer backend announces 0 for a header-less MP3 and learns the real length without a
	// second durationchange: the scrubber must not stay dead for the track.
	it("picks up a duration the element learned without announcing it", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a")], 0)
		await flush()

		h.fake.setSample({ currentTimeMs: 0, durationMs: 0, paused: false, ended: false })
		h.events().onDurationChange()
		expect(useAudioStore.getState().durationMs).toBe(0)

		h.setNow(2_000)
		h.fake.setSample({ currentTimeMs: 500, durationMs: 30_024, paused: false, ended: false })
		h.events().onTimeUpdate()

		expect(useAudioStore.getState().durationMs).toBe(30_024)
	})

	it("leaves an unknown duration at 0", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a")], 0)
		await flush()

		h.setNow(2_000)
		h.fake.setSample({ currentTimeMs: 500, durationMs: Number.POSITIVE_INFINITY, paused: false, ended: false })
		h.events().onTimeUpdate()

		expect(useAudioStore.getState().durationMs).toBe(0)
	})
})

describe("shared media volume", () => {
	it("gives a new element the shared level", async () => {
		setMediaVolume(0.4)
		toggleMediaMuted()

		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a")], 0)

		expect(h.fake.calls.volume.at(-1)).toBe(0.4)
		expect(h.fake.calls.muted.at(-1)).toBe(true)
	})

	it("follows a change made by any player to the element it holds", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a")], 0)
		setMediaVolume(0.25)

		expect(h.fake.calls.volume.at(-1)).toBe(0.25)

		toggleMediaMuted()

		expect(h.fake.calls.muted.at(-1)).toBe(true)
	})
})

describe("source resolve cancellation", () => {
	it("aborts a superseded load's resolve", async () => {
		const h = makeHarness()
		const signals: AbortSignal[] = []

		h.resolveSource.mockImplementation((t, signal) => {
			signals.push(signal)

			return t.uuid === "a" ? new Promise<TrackSource>(() => undefined) : Promise.resolve(urlSource(`src:${t.uuid}`, released))
		})

		void h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()
		expect(signals[0]?.aborted).toBe(false)

		await h.engine.skipNext()
		await flush()

		expect(signals[0]?.aborted).toBe(true)
		expect(signals[1]?.aborted).toBe(false)
	})

	it("a pause does not abort the in-flight load", async () => {
		const h = makeHarness()
		const signals: AbortSignal[] = []

		h.resolveSource.mockImplementation((_t, signal) => {
			signals.push(signal)

			return new Promise<TrackSource>(() => undefined)
		})

		void h.engine.enqueueAndPlay([track("a")], 0)
		await flush()
		h.engine.pause()

		expect(signals[0]?.aborted).toBe(false)
	})

	it("clearQueue aborts the in-flight load", async () => {
		const h = makeHarness()
		const signals: AbortSignal[] = []

		h.resolveSource.mockImplementation((_t, signal) => {
			signals.push(signal)

			return new Promise<TrackSource>(() => undefined)
		})

		void h.engine.enqueueAndPlay([track("a")], 0)
		await flush()
		h.engine.clearQueue()

		expect(signals[0]?.aborted).toBe(true)
	})
})

describe("dispose", () => {
	it("clears the store and tears the element down", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		h.engine.dispose()

		const state = useAudioStore.getState()

		expect(state.queue).toEqual([])
		expect(state.status).toBe("idle")
		expect(h.fake.calls.dispose).toBe(1)
	})
})

describe("enqueue", () => {
	it("starts playing when the queue is empty", async () => {
		const h = makeHarness()

		expect(h.engine.enqueue([track("a"), track("b")], "end")).toBe(2)
		await flush()

		expect(useAudioStore.getState().queue.map(entry => entry.uuid)).toEqual(["a", "b"])
		expect(useAudioStore.getState().status).toBe("playing")
	})

	it("inserts without touching the track playing", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()

		expect(h.engine.enqueue([track("x")], "next")).toBe(1)
		expect(h.engine.enqueue([track("y")], "end")).toBe(1)

		const state = useAudioStore.getState()

		expect(state.queue.map(entry => entry.uuid)).toEqual(["a", "x", "b", "y"])
		expect(state.currentIndex).toBe(0)
		expect(state.status).toBe("playing")
		expect(h.resolveSource).toHaveBeenCalledTimes(1)
		expect(h.fake.calls.load).toEqual(["src:a"])
	})

	it("skips the next track into what Play next queued", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b")], 0)
		await flush()
		h.engine.enqueue([track("x")], "next")
		await h.engine.skipNext()
		await flush()

		expect(h.fake.calls.load).toEqual(["src:a", "src:x"])
	})
})

describe("clear queue and restore", () => {
	it("restores the cleared queue at the track and position it was at, playing", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a"), track("b"), track("c")], 1)
		await flush()
		h.fake.setSample({ currentTimeMs: 42_000, durationMs: 200_000, paused: false, ended: false })

		const snapshot = h.engine.queueSnapshot()

		h.engine.clearQueue()
		expect(useAudioStore.getState().queue).toEqual([])

		if (snapshot === null) {
			throw new Error("expected a snapshot")
		}

		await h.engine.restoreQueue(snapshot)
		await flush()

		const state = useAudioStore.getState()

		expect(state.queue.map(entry => entry.uuid)).toEqual(["a", "b", "c"])
		expect(state.currentIndex).toBe(1)
		expect(state.status).toBe("playing")
		expect(h.fake.calls.seek.at(-1)).toBe(42)
	})

	it("brings a paused queue back paused", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a")], 0)
		await flush()
		h.engine.pause()

		const snapshot = h.engine.queueSnapshot()

		h.engine.clearQueue()

		if (snapshot === null) {
			throw new Error("expected a snapshot")
		}

		const plays = h.fake.calls.play

		await h.engine.restoreQueue(snapshot)
		await flush()

		expect(useAudioStore.getState().status).toBe("paused")
		expect(h.fake.calls.play).toBe(plays)
	})

	it("leaves a queue started since the clear alone", async () => {
		const h = makeHarness()

		await h.engine.enqueueAndPlay([track("a")], 0)
		await flush()

		const snapshot = h.engine.queueSnapshot()

		h.engine.clearQueue()
		await h.engine.enqueueAndPlay([track("z")], 0)
		await flush()

		if (snapshot === null) {
			throw new Error("expected a snapshot")
		}

		await h.engine.restoreQueue(snapshot)

		expect(useAudioStore.getState().queue.map(entry => entry.uuid)).toEqual(["z"])
	})

	it("has nothing to snapshot for an empty queue", () => {
		const h = makeHarness()

		expect(h.engine.queueSnapshot()).toBeNull()
	})
})
