// @vitest-environment happy-dom
import { hasHeldPause } from "@filen/shared/heldPause"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { SlideLayer, SlideMediaInfo } from "../core/presentation/output"
import type { PresentationSessionApi } from "../dom/presentation/protocol"
import { layerTree } from "../react/presentation/show/layers"
import { showMediaMount, type ShowMediaStreams } from "../react/presentation/show/media"
import { buildStageSlide, type ShowMediaHandle, type StageTargets } from "../react/presentation/show/stage"

// A medium in the show: a deflated one still preparing shows its progress and plays once it is ready, and a stream
// the service worker dropped while the element sat paused is asked for again once.

const MEDIA: SlideMediaInfo = { kind: "video", part: "/ppt/media/media1.mp4", contentType: "video/mp4" }
const LAYER = { shape: { slide: 1, id: 4 }, media: MEDIA } as unknown as SlideLayer
const LABELS = {
	openLink: "Open",
	preparing: "Preparing media",
	preparingProgress: (percent: number) => `Preparing media (${String(percent)} %)`,
	unplayable: "Unplayable",
	unavailable: "Unavailable"
}
const EVENTS = { ended: () => undefined, bookmark: () => undefined }
const SESSION = {} as PresentationSessionApi

function flush(): Promise<void> {
	return new Promise(resolve => {
		setTimeout(resolve, 0)
	})
}

describe("show media", () => {
	it("shows a deflated medium's preparation and plays it once it is ready", async () => {
		let ready = false
		let progress: ((value: number) => void) | undefined
		const unsubscribe = vi.fn()
		const streams: ShowMediaStreams = {
			url: () =>
				Promise.resolve(
					ready ? { kind: "url", url: "blob:media", release: () => undefined } : { kind: "refused", reason: "preparing" }
				),
			prepared: (_media, listener) => {
				progress = listener

				return unsubscribe
			}
		}
		const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined)
		const box = document.createElement("div")
		const handle = showMediaMount(streams, { labels: LABELS }).mount(box, LAYER, SESSION, EVENTS)

		handle.command({ command: "play" })
		await flush()

		expect(box.textContent).toBe("Preparing media")

		progress?.(0.4)

		expect(box.textContent).toBe("Preparing media (40 %)")

		ready = true
		progress?.(1)
		await flush()

		expect(unsubscribe).toHaveBeenCalledOnce()
		expect(box.querySelector("video")?.getAttribute("src")).toBe("blob:media")
		expect(play).toHaveBeenCalled()

		handle.release()
		play.mockRestore()
	})

	it.each(["at once", "later"])("leaves the preparation when it ends without the medium (%s), and Play asks again", async when => {
		let stopped: (() => void) | undefined
		const subscribed = vi.fn()
		const unsubscribe = vi.fn()
		const url = vi.fn(() => Promise.resolve({ kind: "refused" as const, reason: "preparing" as const }))
		const statuses: string[] = []
		const streams: ShowMediaStreams = {
			url,
			prepared: (_media, _listener, over) => {
				subscribed()
				stopped = over

				if (when === "at once") over?.()

				return unsubscribe
			}
		}
		const box = document.createElement("div")
		const handle = showMediaMount(streams, { labels: LABELS, onStatus: (_shape, status) => statuses.push(status) }).mount(
			box,
			LAYER,
			SESSION,
			EVENTS
		)

		handle.command({ command: "play" })
		await flush()

		if (when === "later") {
			expect(box.textContent).toBe("Preparing media")
			stopped?.()
		}

		await flush()

		expect(box.textContent).toBe("Unavailable")
		expect(statuses.at(-1)).toBe("unavailable")
		expect(unsubscribe).toHaveBeenCalledOnce()
		// Not tried again by itself.
		expect(url).toHaveBeenCalledOnce()

		handle.click()
		await flush()

		expect(url).toHaveBeenCalledTimes(2)
		expect(subscribed).toHaveBeenCalledTimes(2)

		handle.release()
	})

	it("shows the native controls while the pointer is over the box, also when it was there before the first play", async () => {
		const streams: ShowMediaStreams = { url: () => Promise.resolve({ kind: "url", url: "blob:media", release: () => undefined }) }
		const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined)
		const mounted = async (hoverControls: boolean, over: boolean) => {
			const box = document.createElement("div")
			const layer = { ...LAYER, drawing: { width: 640, height: 360 } } as unknown as SlideLayer
			const handle = showMediaMount(streams, { labels: LABELS, hoverControls }).mount(box, layer, SESSION, EVENTS)

			if (over) box.dispatchEvent(new Event("pointerenter"))

			handle.click()
			await flush()

			return { box, handle, video: box.querySelector("video") as HTMLVideoElement }
		}
		const hovered = await mounted(true, true)

		expect(hovered.video.controls).toBe(true)
		hovered.box.dispatchEvent(new Event("pointerleave"))
		expect(hovered.video.controls).toBe(false)
		hovered.box.dispatchEvent(new Event("pointerenter"))
		expect(hovered.video.controls).toBe(true)

		const away = await mounted(true, false)

		expect(away.video.controls).toBe(false)

		// The editor's canvas: always there.
		const canvas = await mounted(false, false)

		canvas.box.dispatchEvent(new Event("pointerleave"))
		expect(canvas.video.controls).toBe(true)

		for (const { handle } of [hovered, away, canvas]) handle.release()

		play.mockRestore()
	})

	it.each([
		{ width: 200, height: 112, bar: false },
		{ width: 600, height: 140, bar: false },
		{ width: 320, height: 180, bar: true }
	])(
		"shows a video's bar under the press that starts it only on a box high enough ($width x $height), else once the pointer is back",
		async ({ width, height, bar }) => {
			const streams: ShowMediaStreams = { url: () => Promise.resolve({ kind: "url", url: "blob:media", release: () => undefined }) }
			const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined)
			const layer = { ...LAYER, drawing: { width, height } } as unknown as SlideLayer
			const box = document.createElement("div")
			const handle = showMediaMount(streams, { labels: LABELS }).mount(box, layer, SESSION, EVENTS)

			box.dispatchEvent(new Event("pointerenter"))
			handle.click()
			await flush()

			const video = box.querySelector("video") as HTMLVideoElement

			expect(video.controls).toBe(bar)
			box.dispatchEvent(new Event("pointerleave"))
			expect(video.controls).toBe(false)
			box.dispatchEvent(new Event("pointerenter"))
			expect(video.controls).toBe(true)

			handle.release()
			play.mockRestore()
		}
	)

	it.each([
		{ width: 48, height: 48, bar: false },
		{ width: 96, height: 96, bar: false },
		{ width: 400, height: 54, bar: false },
		{ width: 60, height: 300, bar: false },
		{ width: 200, height: 200, bar: true }
	])(
		"shows a sound's bar only on a box with room for it ($width x $height), else a second press pauses it",
		async ({ width, height, bar }) => {
			const streams: ShowMediaStreams = { url: () => Promise.resolve({ kind: "url", url: "blob:media", release: () => undefined }) }
			const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined)
			const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined)
			const layer = {
				...LAYER,
				media: { kind: "audio", part: "/ppt/media/media1.mp3", contentType: "audio/mpeg" },
				drawing: { width, height }
			} as unknown as SlideLayer
			const box = document.createElement("div")
			const handle = showMediaMount(streams, { labels: LABELS }).mount(box, layer, SESSION, EVENTS)

			box.dispatchEvent(new Event("pointerenter"))
			handle.click()
			await flush()

			const audio = box.querySelector("audio") as HTMLAudioElement

			expect(audio.controls).toBe(bar)
			box.dispatchEvent(new Event("pointerleave"))
			box.dispatchEvent(new Event("pointerenter"))
			expect(audio.controls).toBe(bar)

			// The press reaches the box: an audio element without its bar takes none.
			Object.defineProperty(audio, "paused", { configurable: true, get: () => false })
			pause.mockClear()
			handle.click()
			await flush()

			expect(pause).toHaveBeenCalledOnce()

			handle.release()
			play.mockRestore()
			pause.mockRestore()
		}
	)

	it("leaves a click its native control already toggled alone", async () => {
		const streams: ShowMediaStreams = { url: () => Promise.resolve({ kind: "url", url: "blob:media", release: () => undefined }) }
		const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined)
		const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined)
		const box = document.createElement("div")
		const handle = showMediaMount(streams, { labels: LABELS }).mount(box, LAYER, SESSION, EVENTS)

		handle.command({ command: "play" })
		await flush()

		const video = box.querySelector("video") as HTMLVideoElement
		let paused = false

		Object.defineProperty(video, "paused", { configurable: true, get: () => paused })
		play.mockClear()

		// WebKit's button in the middle of the picture pauses it before the click reaches the element.
		video.dispatchEvent(new Event("pointerdown"))
		paused = true
		video.dispatchEvent(new MouseEvent("click", { bubbles: true, clientY: -1000 }))
		await flush()

		expect(play).not.toHaveBeenCalled()

		// The next press is judged on its own.
		video.dispatchEvent(new Event("pointerdown"))
		video.dispatchEvent(new MouseEvent("click", { bubbles: true, clientY: -1000 }))
		await flush()

		expect(play).toHaveBeenCalledOnce()

		handle.release()
		play.mockRestore()
		pause.mockRestore()
	})

	it("loops through the element's own loop with a trim, fade or bookmarks too, and steps the volume under a fade", async () => {
		const streams: ShowMediaStreams = { url: () => Promise.resolve({ kind: "url", url: "blob:media", release: () => undefined }) }
		const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined)
		const layer = {
			...LAYER,
			media: { ...MEDIA, playback: { loop: true }, timing: { fade: { inMs: 1000, outMs: 0 } } }
		} as unknown as SlideLayer
		const box = document.createElement("div")
		const handle = showMediaMount(streams, { labels: LABELS }).mount(box, layer, SESSION, EVENTS)

		handle.command({ command: "play" })
		await flush()

		const video = box.querySelector("video") as HTMLVideoElement

		expect(video.loop).toBe(true)
		expect(video.volume).toBe(0)

		// Silent at the fade's start: the step is the volume's under it.
		handle.control?.({ kind: "volumeBy", by: -0.5 })
		expect(video.volume).toBe(0)
		video.currentTime = 5
		video.dispatchEvent(new Event("play"))
		expect(video.volume).toBeCloseTo(0.5, 5)

		handle.release()
		play.mockRestore()
	})

	it("asks for the stream again once after a network error, resuming where it was", async () => {
		const urls = ["blob:first", "blob:second"]
		const released: string[] = []
		const streams: ShowMediaStreams = {
			url: () => {
				const url = urls.shift() ?? "blob:none"

				return Promise.resolve({ kind: "url", url, release: () => released.push(url) })
			}
		}
		const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined)
		const box = document.createElement("div")
		const handle = showMediaMount(streams, { labels: LABELS }).mount(box, LAYER, SESSION, EVENTS)

		handle.command({ command: "play" })
		await flush()

		const video = box.querySelector("video") as HTMLVideoElement

		video.currentTime = 12
		Object.defineProperty(video, "error", { configurable: true, value: { code: 2 } })
		video.dispatchEvent(new Event("error"))
		await flush()

		expect(released).toEqual(["blob:first"])
		expect(video.getAttribute("src")).toBe("blob:second")
		expect(box.textContent).toBe("")

		// A second network error is the medium's: it says so.
		video.dispatchEvent(new Event("error"))
		await flush()

		expect(box.textContent).toBe("Unplayable")

		handle.release()
		play.mockRestore()
	})

	it("plays a medium on its click trigger's togglePause, and pauses it on the next", async () => {
		const streams: ShowMediaStreams = { url: () => Promise.resolve({ kind: "url", url: "blob:media", release: () => undefined }) }
		const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined)
		const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined)
		const box = document.createElement("div")
		const handle = showMediaMount(streams, { labels: LABELS }).mount(box, LAYER, SESSION, EVENTS)

		handle.command({ command: "toggle" })
		await flush()

		const video = box.querySelector("video") as HTMLVideoElement

		expect(play).toHaveBeenCalledOnce()

		Object.defineProperty(video, "paused", { configurable: true, value: false })
		handle.command({ command: "toggle" })
		await flush()

		expect(pause).toHaveBeenCalled()
		expect(play).toHaveBeenCalledOnce()

		handle.release()
		play.mockRestore()
		pause.mockRestore()
	})

	it("asks nothing of a medium no browser can decode (Windows Media), going to the remux and else saying so", async () => {
		const asf = {
			shape: { slide: 1, id: 4 },
			media: { kind: "video", part: "/ppt/media/media1.asf", contentType: "video/x-ms-asf" }
		} as unknown as SlideLayer
		const released: string[] = []
		const remuxed: HTMLMediaElement[] = []
		const streams: ShowMediaStreams = {
			url: () => Promise.resolve({ kind: "url", url: "blob:media", release: () => released.push("blob:media") }),
			remux: (_session, _media, element) => {
				remuxed.push(element)

				return Promise.resolve(undefined)
			}
		}
		const canPlay = vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("")
		const box = document.createElement("div")
		const handle = showMediaMount(streams, { labels: LABELS }).mount(box, asf, SESSION, EVENTS)

		handle.command({ command: "play" })
		await flush()
		await flush()

		const video = box.querySelector("video") as HTMLVideoElement

		// No request the element would abandon (Firefox logs one under the service worker as a failed load of '').
		expect(video.hasAttribute("src")).toBe(false)
		expect(released).toEqual(["blob:media"])
		expect(remuxed).toEqual([video])
		expect(box.textContent).toBe("Unplayable")

		handle.release()
		canPlay.mockRestore()
	})

	it("still asks for a medium of a sniffed container the element doubts (QuickTime in Chromium)", async () => {
		const mov = {
			shape: { slide: 1, id: 4 },
			media: { kind: "video", part: "/ppt/media/media4.mov", contentType: "video/quicktime" }
		} as unknown as SlideLayer
		const streams: ShowMediaStreams = { url: () => Promise.resolve({ kind: "url", url: "blob:media", release: () => undefined }) }
		const canPlay = vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("")
		const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined)
		const box = document.createElement("div")
		const handle = showMediaMount(streams, { labels: LABELS }).mount(box, mov, SESSION, EVENTS)

		handle.command({ command: "play" })
		await flush()

		expect(box.querySelector("video")?.getAttribute("src")).toBe("blob:media")

		handle.release()
		canPlay.mockRestore()
		play.mockRestore()
	})

	it("lets go of a played medium without loading an empty source", async () => {
		const streams: ShowMediaStreams = { url: () => Promise.resolve({ kind: "url", url: "blob:media", release: () => undefined }) }
		const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined)
		const load = vi.spyOn(HTMLMediaElement.prototype, "load")
		const box = document.createElement("div")
		const handle = showMediaMount(streams, { labels: LABELS }).mount(box, LAYER, SESSION, EVENTS)

		handle.command({ command: "play" })
		await flush()
		handle.release()

		expect(load).not.toHaveBeenCalled()
		expect(box.querySelector("video")).toBeNull()

		play.mockRestore()
		load.mockRestore()
	})

	it("pauses a playing video pressed on its picture, leaving presses on its control bar to the bar", async () => {
		const streams: ShowMediaStreams = { url: () => Promise.resolve({ kind: "url", url: "blob:media", release: () => undefined }) }
		const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined)
		const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined)
		const box = document.createElement("div")
		const handle = showMediaMount(streams, { labels: LABELS }).mount(box, LAYER, SESSION, EVENTS)
		const advanced = vi.fn()

		box.addEventListener("click", advanced)
		handle.command({ command: "play" })
		await flush()

		const video = box.querySelector("video") as HTMLVideoElement

		Object.defineProperty(video, "paused", { configurable: true, value: false })
		video.getBoundingClientRect = () => ({ top: 0, bottom: 300, left: 0, right: 400, width: 400, height: 300, x: 0, y: 0 }) as DOMRect
		video.controls = true
		video.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 200, clientY: 290 }))
		await flush()

		expect(pause).not.toHaveBeenCalled()

		video.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 200, clientY: 100 }))
		await flush()

		expect(pause).toHaveBeenCalled()
		expect(advanced).not.toHaveBeenCalled()

		handle.release()
		play.mockRestore()
		pause.mockRestore()
	})
	it("plays a transition sound from its stream, looped when asked, and lets the stream go when stopped", async () => {
		const released: string[] = []
		const asked: unknown[] = []
		const streams: ShowMediaStreams = {
			url: (_session, media) => {
				asked.push(media)

				return Promise.resolve({ kind: "url", url: "blob:chime", release: () => released.push("blob:chime") })
			}
		}
		const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined)
		const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined)
		const mount = showMediaMount(streams, { labels: LABELS })
		const sound = mount.sound?.(SESSION, { part: "/ppt/media/audio1.wav", loop: true })

		await flush()

		expect(asked).toEqual([{ kind: "audio", part: "/ppt/media/audio1.wav", contentType: "audio/wav" }])
		expect(play).toHaveBeenCalledOnce()

		const element = play.mock.contexts[0] as HTMLAudioElement

		expect(element.loop).toBe(true)
		expect(element.getAttribute("src")).toBe("blob:chime")

		sound?.stop()

		expect(pause).toHaveBeenCalled()
		expect(released).toEqual(["blob:chime"])

		play.mockRestore()
		pause.mockRestore()
	})
})

// A transition sound whose stream is still being prepared: started once it is ready, unless the show went past it.
describe("show media: a transition sound still preparing", () => {
	const PART = "/ppt/media/audio1.wav"

	beforeEach(() => {
		vi.useFakeTimers()
		vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined)
		vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined)
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	async function preparing(loop = false) {
		const state = { ready: false }
		const prepared: { progress: (value: number) => void; stopped: (() => void) | undefined }[] = []
		const released = vi.fn()
		const unsubscribe = vi.fn()
		const url = vi.fn(() =>
			Promise.resolve(
				state.ready
					? { kind: "url" as const, url: "blob:chime", release: released }
					: { kind: "refused" as const, reason: "preparing" as const }
			)
		)
		const streams: ShowMediaStreams = {
			url,
			prepared: (media, progress, stopped) => {
				expect(media.part).toBe(PART)
				prepared.push({ progress, stopped })
				progress(0)

				return unsubscribe
			}
		}
		const sound = showMediaMount(streams, { labels: LABELS }).sound?.(SESSION, { part: PART, loop })

		await vi.advanceTimersByTimeAsync(0)

		expect(url).toHaveBeenCalledOnce()
		expect(prepared).toHaveLength(1)

		return {
			sound,
			url,
			released,
			unsubscribe,
			stopped: () => prepared[0]?.stopped?.(),
			ready: async (after: number) => {
				await vi.advanceTimersByTimeAsync(after)
				state.ready = true
				prepared[0]?.progress(1)
				prepared[0]?.progress(1)
				await vi.advanceTimersByTimeAsync(0)
			}
		}
	}

	it("plays once when it is ready", async () => {
		const { sound, url, released, unsubscribe, ready } = await preparing()

		await ready(300)

		expect(url).toHaveBeenCalledTimes(2)
		expect(unsubscribe).toHaveBeenCalledOnce()
		expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce()

		sound?.stop()

		expect(released).toHaveBeenCalledOnce()
	})

	it.each(["stop", "leave"] as const)("plays nothing after a %s while it prepares", async how => {
		const { sound, url, unsubscribe, ready } = await preparing()

		sound?.[how]?.()

		expect(unsubscribe).toHaveBeenCalledOnce()

		await ready(300)

		expect(url).toHaveBeenCalledOnce()
		expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled()
	})

	it("asks no more when the preparation ended without it", async () => {
		const { url, unsubscribe, stopped, ready } = await preparing()

		stopped()
		await ready(0)

		expect(unsubscribe).toHaveBeenCalledOnce()
		expect(url).toHaveBeenCalledOnce()
		expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled()
	})

	it("drops one ready long after its transition, but not a loop, which plays on over the slides after it", async () => {
		const once = await preparing()

		await once.ready(10_000)

		expect(once.url).toHaveBeenCalledOnce()
		expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled()

		const looped = await preparing(true)

		looped.sound?.leave?.()
		await looped.ready(10_000)

		expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce()
	})
})

// Linux WebKit loses a pause made while a seek is in flight (@filen/shared/heldPause): the medium pauses once the seek
// lands, a play or toggle in the meantime drops that pause, and a new stream is not paused for the old one's seek.
describe("show media: a pause while a seek is in flight", () => {
	const streams: ShowMediaStreams = { url: () => Promise.resolve({ kind: "url", url: "blob:media", release: () => undefined }) }
	let paused = true
	let seeking = false

	beforeEach(() => {
		vi.useFakeTimers()
		paused = true
		seeking = false
		vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => {
			paused = false

			return Promise.resolve()
		})
		vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {
			paused = true
		})
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	async function playing() {
		const box = document.createElement("div")
		const handle = showMediaMount(streams, { labels: LABELS }).mount(box, LAYER, SESSION, EVENTS)

		handle.command({ command: "play" })
		await vi.advanceTimersByTimeAsync(0)

		const video = box.querySelector("video") as HTMLVideoElement

		Object.defineProperty(video, "paused", { configurable: true, get: () => paused })
		Object.defineProperty(video, "seeking", { configurable: true, get: () => seeking })

		return { box, handle, video }
	}

	function landSeek(video: HTMLMediaElement): void {
		seeking = false
		video.dispatchEvent(new Event("seeked"))
	}

	it("pauses at once when no seek is in flight", async () => {
		const { handle, video } = await playing()

		handle.command({ command: "pause" })
		await vi.advanceTimersByTimeAsync(0)

		expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledOnce()
		expect(hasHeldPause(video)).toBe(false)

		handle.release()
	})

	it("holds a pause until the seek lands", async () => {
		const { handle, video } = await playing()

		seeking = true
		handle.command({ command: "pause" })
		await vi.advanceTimersByTimeAsync(0)

		expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled()

		landSeek(video)

		expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledOnce()
		expect(hasHeldPause(video)).toBe(false)

		handle.release()
	})

	it("holds a stop's pause for its own seek to the start", async () => {
		const { handle, video } = await playing()

		video.currentTime = 4
		seeking = true
		handle.command({ command: "stop" })
		await vi.advanceTimersByTimeAsync(0)

		expect(video.currentTime).toBe(0)
		expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled()

		landSeek(video)

		expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledOnce()

		handle.release()
	})

	it("takes a toggle during the hold as play: the pause is dropped and the medium plays on", async () => {
		const { handle, video } = await playing()

		seeking = true
		handle.command({ command: "toggle" })
		await vi.advanceTimersByTimeAsync(0)

		expect(hasHeldPause(video)).toBe(true)

		handle.command({ command: "toggle" })
		await vi.advanceTimersByTimeAsync(0)
		landSeek(video)
		await vi.advanceTimersByTimeAsync(5000)

		expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled()
		expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(2)
		expect(paused).toBe(false)

		handle.release()
	})

	it("drops a held pause when a press on the picture asks to play", async () => {
		const { handle, video } = await playing()

		seeking = true
		handle.command({ command: "pause" })
		await vi.advanceTimersByTimeAsync(0)
		handle.click()
		await vi.advanceTimersByTimeAsync(0)
		landSeek(video)

		expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled()
		expect(paused).toBe(false)

		handle.release()
	})

	it("keeps the pause of a medium let go mid-seek, made once the seek lands or the hold's bound passes", async () => {
		const first = await playing()

		seeking = true
		first.handle.release()

		expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled()

		landSeek(first.video)

		expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledOnce()

		paused = true
		vi.mocked(HTMLMediaElement.prototype.pause).mockClear()

		const second = await playing()

		seeking = true
		second.handle.release()
		await vi.advanceTimersByTimeAsync(3000)

		expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledOnce()
		expect(hasHeldPause(second.video)).toBe(false)
	})

	it("drops a held pause when the stream is asked for again after a network error", async () => {
		const urls = ["blob:first", "blob:second"]
		const reopening: ShowMediaStreams = {
			url: () => Promise.resolve({ kind: "url", url: urls.shift() ?? "blob:none", release: () => undefined })
		}
		const box = document.createElement("div")
		const handle = showMediaMount(reopening, { labels: LABELS }).mount(box, LAYER, SESSION, EVENTS)

		handle.command({ command: "play" })
		await vi.advanceTimersByTimeAsync(0)

		const video = box.querySelector("video") as HTMLVideoElement

		Object.defineProperty(video, "paused", { configurable: true, get: () => paused })
		Object.defineProperty(video, "seeking", { configurable: true, get: () => seeking })
		seeking = true
		handle.command({ command: "pause" })
		await vi.advanceTimersByTimeAsync(0)

		expect(hasHeldPause(video)).toBe(true)

		Object.defineProperty(video, "error", { configurable: true, value: { code: 2 } })
		video.dispatchEvent(new Event("error"))
		await vi.advanceTimersByTimeAsync(0)

		expect(video.getAttribute("src")).toBe("blob:second")
		expect(hasHeldPause(video)).toBe(false)

		landSeek(video)

		expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled()

		handle.release()
	})

	it("holds a transition sound's stop until a loop's seek lands", async () => {
		const sound = showMediaMount(streams, { labels: LABELS }).sound?.(SESSION, { part: "/ppt/media/audio1.wav", loop: true })

		await vi.advanceTimersByTimeAsync(0)

		const element = vi.mocked(HTMLMediaElement.prototype.play).mock.contexts[0] as HTMLAudioElement

		Object.defineProperty(element, "seeking", { configurable: true, get: () => seeking })
		seeking = true
		sound?.stop()

		expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled()
		expect(element.hasAttribute("src")).toBe(false)

		landSeek(element)

		expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledOnce()
	})
})

// PowerPoint's Video Playback options in the show: Hide While Not Playing (showWhenStopped="0") hides the poster and the
// box until the medium plays; Play Full Screen (fullScrn) puts the playing video over the whole slide.
describe("show media: hide while not playing and play full screen", () => {
	const streams: ShowMediaStreams = { url: () => Promise.resolve({ kind: "url", url: "blob:media", release: () => undefined }) }

	// The stage's nesting: the slide box, the medium's layer element with its poster bitmap, and the box beside it.
	function stage(playback: SlideMediaInfo["playback"]) {
		const slide = document.createElement("div")
		const host = document.createElement("div")
		const poster = document.createElement("canvas")
		const box = document.createElement("div")

		slide.dataset["foShowSlide"] = ""
		poster.className = "fo-show-bitmap"
		poster.dataset["foShowShape"] = "4"
		host.append(poster, box)
		slide.append(host)
		document.body.append(slide)

		return { slide, poster, box, layer: { ...LAYER, media: { ...MEDIA, playback } } as unknown as SlideLayer }
	}

	it("hides the poster and box while stopped in the show, showing them while it plays", async () => {
		const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined)
		const { slide, poster, box, layer } = stage({ hideWhenStopped: true })
		const handle = showMediaMount(streams, { labels: LABELS, hoverControls: true }).mount(box, layer, SESSION, EVENTS)

		expect(box.style.visibility).toBe("hidden")
		expect(poster.style.opacity).toBe("0")

		handle.command({ command: "play" })
		await flush()

		const video = box.querySelector("video")

		video?.dispatchEvent(new Event("play"))

		expect(box.style.visibility).toBe("")
		expect(poster.style.opacity).toBe("")

		video?.dispatchEvent(new Event("pause"))

		expect(box.style.visibility).toBe("hidden")
		expect(poster.style.opacity).toBe("0")

		handle.release()
		slide.remove()
		play.mockRestore()
	})

	it("keeps the box of a video whose poster its group draws, for the click on it that plays it", async () => {
		const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined)
		const { slide, poster, box, layer } = stage({ hideWhenStopped: true })

		// The group's bitmap (shape 3) holds the poster.
		poster.dataset["foShowShape"] = "3"

		const handle = showMediaMount(streams, { labels: LABELS, hoverControls: true }).mount(box, layer, SESSION, EVENTS)

		expect([box.style.visibility, poster.style.opacity]).toEqual(["", ""])

		handle.click()
		await flush()

		const video = box.querySelector("video")

		expect(play).toHaveBeenCalledTimes(1)

		video?.dispatchEvent(new Event("play"))
		video?.dispatchEvent(new Event("pause"))

		expect([box.style.visibility, poster.style.opacity]).toEqual(["", ""])

		handle.release()
		slide.remove()
		play.mockRestore()
	})

	it("leaves the poster shown on the editor's canvas and when the option is off", () => {
		const editor = stage({ hideWhenStopped: true })
		const off = stage({})

		showMediaMount(streams, { labels: LABELS, hoverControls: false }).mount(editor.box, editor.layer, SESSION, EVENTS).release()
		showMediaMount(streams, { labels: LABELS, hoverControls: true }).mount(off.box, off.layer, SESSION, EVENTS).release()

		expect([editor.box.style.visibility, editor.poster.style.opacity, off.box.style.visibility, off.poster.style.opacity]).toEqual([
			"",
			"",
			"",
			""
		])

		editor.slide.remove()
		off.slide.remove()
	})

	it("plays a full screen video over the whole slide on black, back in its box once paused", async () => {
		const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined)
		const { slide, box, layer } = stage({ fullScreen: true })
		const handle = showMediaMount(streams, { labels: LABELS, hoverControls: true }).mount(box, layer, SESSION, EVENTS)

		handle.command({ command: "play" })
		await flush()

		const video = box.querySelector("video")

		expect(video).not.toBeNull()

		video?.dispatchEvent(new Event("play"))

		expect(video?.parentElement).toBe(slide)
		expect(video?.style.background).toBe("#000")

		// A press on the picture over the slide still pauses it and never reaches the slide's advance.
		const advance = vi.fn()

		slide.addEventListener("click", advance)
		video?.dispatchEvent(new MouseEvent("click", { bubbles: true, clientY: -1000 }))

		expect(advance).not.toHaveBeenCalled()

		video?.dispatchEvent(new Event("pause"))

		expect(video?.parentElement).toBe(box)
		expect(video?.style.background).toBe("transparent")

		handle.release()
		slide.remove()
		play.mockRestore()
	})

	it("keeps the bar of a video over the slide when the pointer's leaving its box is told late", async () => {
		const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined)
		const { slide, box, layer } = stage({ fullScreen: true })
		const handle = showMediaMount(streams, { labels: LABELS, hoverControls: true }).mount(
			box,
			{ ...layer, drawing: { width: 640, height: 360 } } as unknown as SlideLayer,
			SESSION,
			EVENTS
		)

		box.dispatchEvent(new Event("pointerenter"))
		handle.click()
		await flush()

		const video = box.querySelector("video") as HTMLVideoElement

		video.dispatchEvent(new Event("play"))
		video.dispatchEvent(new Event("pointerenter"))
		box.dispatchEvent(new Event("pointerleave"))
		expect(video.controls).toBe(true)

		video.dispatchEvent(new Event("pointerleave"))
		expect(video.controls).toBe(false)

		// Paused with the pointer over the slide beside its box: the bar goes with it, and comes with the pointer.
		video.dispatchEvent(new Event("pointerenter"))
		video.dispatchEvent(new Event("pause"))
		expect(video.parentElement).toBe(box)
		expect(video.controls).toBe(false)
		box.dispatchEvent(new Event("pointerenter"))
		expect(video.controls).toBe(true)

		handle.release()
		slide.remove()
		play.mockRestore()
	})
})

describe("show media: keyboard hotspots", () => {
	it("gives each medium a labelled hotspot that presses it (or runs its trigger) without reaching the slide", () => {
		const media = (id: number, alt?: string, kind: SlideMediaInfo["kind"] = "video"): SlideLayer =>
			({
				shape: { slide: 1, id },
				drawing: { width: 100, height: 50 },
				matrix: [1, 0, 0, 1, id * 100, 0],
				role: "media",
				...(alt === undefined ? {} : { alt }),
				media: { ...MEDIA, kind }
			}) as unknown as SlideLayer
		const render = { ref: 1, layers: [media(4, "Intro"), media(5, undefined, "audio"), media(6, "Trailer")] } as never
		const pressed: number[] = []
		const triggered: number[] = []
		const handles = new Map<number, ShowMediaHandle>()
		const targets: StageTargets = {
			action: () => undefined,
			trigger: shape => triggered.push(shape),
			link: () => undefined,
			session: undefined,
			mediaEvents: () => EVENTS,
			media: {
				mount: (_box, layer) => {
					const handle = { command: () => undefined, click: () => pressed.push(layer.shape.id), release: () => undefined }

					handles.set(layer.shape.id, handle)

					return handle
				}
			},
			labels: {
				action: () => "",
				trigger: () => "",
				link: () => ""
			}
		}
		const stage = buildStageSlide(document, { w: 1280, h: 720 }, [], layerTree(Int32Array.of(), Int32Array.of()), 0)
		const advance = vi.fn()

		document.body.append(stage.element)
		stage.element.addEventListener("click", advance)
		// Shape 6 plays from its own click trigger.
		stage.targets(render, () => -1, new Set([6]), targets)

		const keys = [...stage.element.querySelectorAll<HTMLButtonElement>("button[data-fo-media]")]

		// Without the host's label: the shape's description, else its kind.
		expect(keys.map(key => key.getAttribute("aria-label"))).toEqual(["Intro", "audio", "Trailer"])
		expect(keys.map(key => key.style.pointerEvents)).toEqual(["none", "none", "none"])

		for (const key of keys) key.click()

		expect(pressed).toEqual([4, 5])
		expect(triggered).toEqual([6])
		expect(advance).not.toHaveBeenCalled()

		// A focused hotspot names its medium; one taken off the slide (playing on past it) takes its hotspot along.
		expect(stage.mediaAt(keys[1] ?? null)).toBe(handles.get(5))
		expect(stage.take(5)).toBeDefined()
		expect(keys[1]?.isConnected).toBe(false)
		expect(stage.mediaAt(keys[1] ?? null)).toBeUndefined()

		stage.release()
	})
})

describe("show actions: the opacity a hotspot shows at", () => {
	it("hands an action the opacity its layer shows at, animated and inherited", () => {
		const action = { kind: "refused", what: "macro" } as never
		const render = {
			ref: 1,
			layers: [
				{ shape: { slide: 1, id: 3 }, drawing: { width: 100, height: 50 }, matrix: [1, 0, 0, 1, 0, 0], actions: { click: action } }
			]
		} as never
		const shown: number[] = []
		const targets: StageTargets = {
			action: (_action, _layer, _event, opacity) => shown.push(opacity),
			trigger: () => undefined,
			link: () => undefined,
			session: undefined,
			mediaEvents: () => EVENTS,
			labels: { action: () => "", trigger: () => "", link: () => "" }
		}
		const stage = buildStageSlide(document, { w: 1280, h: 720 }, [], layerTree(Int32Array.of(), Int32Array.of()), 0)

		document.body.append(stage.element)
		stage.targets(render, () => -1, new Set(), targets)

		const button = stage.element.querySelector<HTMLButtonElement>("button[data-fo-action]")

		button?.click()
		stage.element.style.opacity = "0.5"
		button?.style.setProperty("opacity", "0.5")
		button?.click()
		stage.element.style.visibility = "hidden"
		button?.click()

		expect(shown).toEqual([1, 0.25, 0])

		stage.release()
		stage.element.remove()
	})
})
