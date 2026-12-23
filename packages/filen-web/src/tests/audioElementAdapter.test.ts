// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest"

vi.mock("@/features/preview/lib/previewStream", () => ({
	isMediaStreamAvailable: () => false,
	previewStreamUrl: vi.fn(),
	releasePreviewStream: vi.fn(),
	holdPreviewStreamAlive: () => () => undefined
}))
vi.mock("@/lib/media/playback/audioStream", () => ({ audioMediaSource: vi.fn(), openDecodedAudioStream: vi.fn() }))

import { createDomAudioAdapter } from "@/features/audio/lib/bytes"
import { isPlayRefused, type AudioElementEvents, type TrackSource } from "@/features/audio/lib/engine"
import { BlockSource, type ReadRange } from "@filen/shared/videos"
import { classifyMediaError, MEDIA_FORMAT_UNSUPPORTED, MEDIA_PLAYBACK_FAILED, type MediaFailureKind } from "@/lib/media/mediaFailure"
import { asErrorDTO, type ErrorDTO } from "@/lib/sdk/errors"

const MEDIA_ERR_SRC_NOT_SUPPORTED = 4

// The adapter's own <audio>, with the media behaviour jsdom lacks stubbed: `load` is inert, `play`
// rejects as a browser does for a source it cannot play, and `error` is settable.
function makeAdapter(): {
	element: HTMLAudioElement
	failures: (() => Promise<ErrorDTO | null>)[]
	adapter: ReturnType<typeof createDomAudioAdapter>
	setError: (code: number | null) => void
	pauses: { count: number }
	mediaEvents: string[]
} {
	let error: MediaError | null = null
	const failures: (() => Promise<ErrorDTO | null>)[] = []
	const pauses = { count: 0 }
	const mediaEvents: string[] = []

	vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined)
	vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
		Promise.reject(new DOMException("no supported source", "NotSupportedError"))
	)

	const listen = vi.spyOn(HTMLMediaElement.prototype, "addEventListener")

	const events: AudioElementEvents = {
		onTimeUpdate: () => undefined,
		onDurationChange: () => undefined,
		onEnded: () => undefined,
		onError: failure => {
			failures.push(failure)
		},
		onPause: () => {
			pauses.count++
		},
		onMediaEvent: kind => {
			mediaEvents.push(kind)
		}
	}
	const adapter = createDomAudioAdapter(events)
	const element = listen.mock.contexts[0]

	if (!(element instanceof HTMLAudioElement)) {
		throw new Error("adapter created no element")
	}

	// jsdom has no `error` on its media elements.
	Object.defineProperty(element, "error", { configurable: true, get: () => error })

	return {
		element,
		failures,
		adapter,
		pauses,
		mediaEvents,
		setError: code => {
			error = code === null ? null : ({ code } as MediaError)
		}
	}
}

function readableBytes(): { source: TrackSource; read: ReturnType<typeof vi.fn<ReadRange>> } {
	const read = vi.fn<ReadRange>((start, end) => Promise.resolve(new Uint8Array(end - start)))
	const blocks = new BlockSource(64, read)

	return {
		source: {
			media: { kind: "url", url: "/sw/download/a" },
			classify: code => classifyMediaError(code, blocks),
			release: () => undefined
		},
		read
	}
}

describe("DOM audio adapter — media events", () => {
	it("forwards its data events, an abort or emptied only once the current source started loading", () => {
		const { element, adapter, mediaEvents } = makeAdapter()

		adapter.load(readableBytes().source)
		element.dispatchEvent(new Event("abort"))
		element.dispatchEvent(new Event("emptied"))
		element.dispatchEvent(new Event("loadstart"))
		element.dispatchEvent(new Event("emptied"))
		element.dispatchEvent(new Event("waiting"))
		element.dispatchEvent(new Event("stalled"))
		element.dispatchEvent(new Event("suspend"))
		element.dispatchEvent(new Event("playing"))

		expect(mediaEvents).toEqual(["emptied", "waiting", "stalled", "suspend", "playing"])
	})
})

describe("DOM audio adapter — failures", () => {
	it("classifies one failure once, shared by the error event and the play() it rejects", async () => {
		const { element, failures, adapter, setError } = makeAdapter()
		const { source, read } = readableBytes()

		adapter.load(source)
		setError(MEDIA_ERR_SRC_NOT_SUPPORTED)
		element.dispatchEvent(new Event("error"))

		const fromPlay = await adapter.play().then(
			() => null,
			(error: unknown) => asErrorDTO(error)
		)
		const fromEvent = await failures[0]?.()

		expect(fromEvent?.kind).toBe(MEDIA_FORMAT_UNSUPPORTED)
		expect(fromPlay).toBe(fromEvent)
		expect(read).toHaveBeenCalledOnce()
	})

	it("reports nothing for a failure of a source the element has since replaced", async () => {
		const { element, failures, adapter, setError } = makeAdapter()

		adapter.load(readableBytes().source)
		setError(MEDIA_ERR_SRC_NOT_SUPPORTED)
		element.dispatchEvent(new Event("error"))
		setError(null)

		expect(await failures[0]?.()).toBeNull()
	})

	it("rejects a play() refused for any other reason as a playback failure", async () => {
		const { adapter } = makeAdapter()

		adapter.load(readableBytes().source)

		const error = await adapter.play().then(
			() => null,
			(rejection: unknown) => asErrorDTO(rejection)
		)

		expect(error?.kind).toBe(MEDIA_PLAYBACK_FAILED)
	})

	it("keeps a play() refused for want of user activation as NotAllowedError", async () => {
		const { adapter } = makeAdapter()

		vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
			Promise.reject(new DOMException("needs a gesture", "NotAllowedError"))
		)
		adapter.load(readableBytes().source)

		const error = await adapter.play().then(
			() => null,
			(rejection: unknown) => rejection
		)

		expect(isPlayRefused(error)).toBe(true)
	})
})

describe("DOM audio adapter — pauses", () => {
	it("reports a pause of the element, but not the one at its end or on a failure", () => {
		const { element, adapter, pauses, setError } = makeAdapter()
		let ended = false

		Object.defineProperty(element, "ended", { configurable: true, get: () => ended })
		adapter.load(readableBytes().source)

		element.dispatchEvent(new Event("pause"))
		expect(pauses.count).toBe(1)

		ended = true
		element.dispatchEvent(new Event("pause"))
		expect(pauses.count).toBe(1)

		ended = false
		setError(MEDIA_ERR_SRC_NOT_SUPPORTED)
		element.dispatchEvent(new Event("pause"))
		expect(pauses.count).toBe(1)
	})
})

describe("DOM audio adapter — MediaSource sources", () => {
	it("plays only once the session is attached, and reports what the session detects as the source's failure", async () => {
		const { element, failures, adapter } = makeAdapter()
		const attached = Promise.withResolvers<undefined>()
		const report: { fail: ((kind: MediaFailureKind) => void) | null } = { fail: null }
		const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve())
		const attach = vi.fn((target: HTMLMediaElement, onFailure: (kind: MediaFailureKind) => void) => {
			expect(target).toBe(element)
			report.fail = onFailure

			return attached.promise
		})

		adapter.load({ media: { kind: "session", attach }, classify: () => Promise.resolve("other"), release: () => undefined })

		const playing = adapter.play()

		await Promise.resolve()
		expect(play).not.toHaveBeenCalled()

		attached.resolve(undefined)
		await playing
		expect(play).toHaveBeenCalledOnce()

		report.fail?.("format")
		expect((await failures[0]?.())?.kind).toBe(MEDIA_FORMAT_UNSUPPORTED)
	})

	function attachingAdapter() {
		const made = makeAdapter()
		const attached = Promise.withResolvers<undefined>()
		const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve())

		vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined)
		made.adapter.load({
			media: { kind: "session", attach: () => attached.promise },
			classify: () => Promise.resolve("other"),
			release: () => undefined
		})

		return { ...made, attached, play }
	}

	function rejectionOf(playing: Promise<void>): Promise<unknown> {
		return playing.then(
			() => null,
			(error: unknown) => error
		)
	}

	it.each(["pause", "clear", "dispose"] as const)("does not start behind a %s made while the session attaches", async refusal => {
		const { adapter, attached, play } = attachingAdapter()
		const playing = rejectionOf(adapter.play())

		adapter[refusal]()
		attached.resolve(undefined)

		expect(await playing).toMatchObject({ name: "AbortError" })
		expect(play).not.toHaveBeenCalled()
	})

	it("starts once when it is paused and played again while the session attaches", async () => {
		const { adapter, attached, play } = attachingAdapter()
		const refused = rejectionOf(adapter.play())

		adapter.pause()

		const playing = adapter.play()

		attached.resolve(undefined)
		await playing

		expect(await refused).toMatchObject({ name: "AbortError" })
		expect(play).toHaveBeenCalledOnce()
	})

	it("does not start the next source for a play asked of the one it replaced", async () => {
		const { adapter, attached, play } = attachingAdapter()
		const playing = rejectionOf(adapter.play())

		adapter.load(readableBytes().source)
		attached.resolve(undefined)

		expect(await playing).toMatchObject({ name: "AbortError" })
		expect(play).not.toHaveBeenCalled()
	})
})

describe("DOM audio adapter — a pause while a seek is in flight", () => {
	function seeking(element: HTMLAudioElement, value: boolean): void {
		Object.defineProperty(element, "seeking", { configurable: true, get: () => value })
	}

	it("holds the pause until the seek lands", () => {
		const { element, adapter } = makeAdapter()
		const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined)

		seeking(element, true)
		adapter.pause()
		expect(pause).not.toHaveBeenCalled()

		seeking(element, false)
		element.dispatchEvent(new Event("seeked"))
		expect(pause).toHaveBeenCalledOnce()
	})

	it("drops the held pause when it is asked to play", async () => {
		const { element, adapter } = makeAdapter()
		const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined)

		vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve())
		seeking(element, true)
		adapter.pause()
		await adapter.play()
		element.dispatchEvent(new Event("seeked"))

		expect(pause).not.toHaveBeenCalled()
	})
})
