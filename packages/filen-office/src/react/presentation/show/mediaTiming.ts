import { pauseMedia, type PausableMedia } from "@filen/shared/heldPause"
import { BookmarkCursor, fadeGain, playWindow, type MediaTiming, type PlayWindow } from "../../../core/anim/media"

// A medium's trim, fade and bookmarks applied to its <video>/<audio> while it plays (core/anim/media.ts holds the
// rules): playback starts at the trimmed start and stops (or loops back) at the trimmed end, the volume follows the
// fade, and each bookmark reached fires its trigger. A loop at the medium's own end is the element's (its loop
// attribute): a seek made there races the engine's end of playback, and WebKit then ends the element where it went. The
// element is sampled once per animation frame while it plays and never otherwise; a frame costs a few comparisons (the
// bookmark cursor walks only what was passed), so a bookmark fires within the frame its time is reached. A hidden page
// runs no frames while its media play on: there the element's timeupdate (a few a second) does the frame's work instead,
// a step behind at most.

export interface MediaTimingHooks {
	// A bookmark reached while playing (its name).
	bookmark(name: string): void
	// The trimmed end reached without looping: the medium stopped there.
	ended(): void
}

// The length of each medium a page has loaded the metadata of (ms), by session and part: what the Video and Audio
// tabs' Trim dialog shows its start and end times against without loading the medium again. Held weakly by session.
const durations = new WeakMap<object, Map<string, number>>()

export function noteMediaDuration(session: object, part: string, durationSeconds: number): void {
	if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return

	let parts = durations.get(session)

	if (parts === undefined) {
		parts = new Map()
		durations.set(session, parts)
	}

	parts.set(part, Math.round(durationSeconds * 1000))
}

export function knownMediaDuration(session: object, part: string): number | undefined {
	return durations.get(session)?.get(part)
}

// What drives the frames: requestAnimationFrame on the page; tests pass their own.
export interface FrameSource {
	request(callback: () => void): number
	cancel(handle: number): void
}

// The page's animation frames, read from the global at call time (no DOM typings needed where this is imported).
const PAGE_FRAMES: FrameSource = {
	request: callback => (Reflect.get(globalThis, "requestAnimationFrame") as (callback: () => void) => number)(callback),
	cancel: handle => {
		const cancel = Reflect.get(globalThis, "cancelAnimationFrame") as (handle: number) => void

		cancel(handle)
	}
}

// What the driver reads and sets of the element (an HTMLMediaElement has all of it).
export interface TimedMedia extends PausableMedia {
	currentTime: number
	volume: number
	readonly duration: number
	readonly paused: boolean
	play(): Promise<void>
	addEventListener(type: string, listener: () => void): void
	removeEventListener(type: string, listener: () => void): void
}

// A position within a millisecond of the window's start or end counts as there (float seconds round-trip).
const END_SLACK_MS = 1
// An end trimmed by no more than this is the medium's own end to a loop: a seek this close to it races the engine's end of
// playback all the same.
const LOOP_TAIL_MS = 100
// How far from the medium's end the last sample, and from its start the next one, may be for a jump back to be the
// element's loop (a hidden page samples a few times a second).
const WRAP_MS = 500
// A seek landing this little after the last sample is one the samples already followed.
const FOLLOWED_MS = 100
// Below this gain the volume heard says nothing of the volume under the fade.
const MIN_GAIN = 0.1
// Element volumes this close are the same.
const VOLUME_SLACK = 0.001

export class MediaTimingDriver {
	private readonly element: TimedMedia
	private readonly timing: MediaTiming
	private readonly hooks: MediaTimingHooks
	private readonly frames: FrameSource
	private readonly loop: boolean
	// The volume the fade scales (0..1): the file's (p:cMediaNode vol), until the user sets another.
	private volume: number
	// The gain last applied, and what the element's volume read then: another reading is the user's. Read back, as an
	// element may ignore the write (iOS).
	private gain = 1
	private heard: number
	private readonly cursor: BookmarkCursor
	private window: PlayWindow
	private frame = -1
	// Frames run, and how many had run at the last timeupdate: none since means the page is not running frames.
	private framesRun = 0
	private framesAtUpdate = 0
	// The medium position the last frame saw (ms); bookmarks between it and the next are crossed.
	private lastMs = -1
	// A seek asked for outside the driver is in flight: a jump back is that seek, not the element's loop.
	private sought = false
	private disposed = false
	private readonly listeners: (readonly [string, () => void])[] = []
	private readonly fire = (name: string): void => {
		this.hooks.bookmark(name)
	}

	constructor(
		element: TimedMedia,
		timing: MediaTiming,
		hooks: MediaTimingHooks,
		options: { readonly loop: boolean; readonly volume: number; readonly frames?: FrameSource }
	) {
		this.element = element
		this.timing = timing
		this.hooks = hooks
		this.frames = options.frames ?? PAGE_FRAMES
		this.loop = options.loop
		this.volume = clampVolume(options.volume)
		this.heard = element.volume
		this.cursor = new BookmarkCursor(timing.bookmarks)
		this.window = playWindow(timing, element.duration * 1000)

		this.listen("loadedmetadata", () => {
			this.window = playWindow(this.timing, this.element.duration * 1000)
		})
		this.listen("play", () => {
			this.resumed()
		})
		this.listen("seeked", () => {
			const ms = this.element.currentTime * 1000

			if (ms < this.lastMs || ms > this.lastMs + FOLLOWED_MS) this.jumped(ms)

			this.sought = false
		})
		this.listen("pause", () => {
			this.stop()
		})
		this.listen("ended", () => {
			this.stop()
		})
		this.listen("timeupdate", () => {
			if (this.framesRun === this.framesAtUpdate) this.tick()

			this.framesAtUpdate = this.framesRun
		})
		this.applyGain(this.window.startMs)
	}

	// The element time (seconds) for a show position `atMs` from the medium's (trimmed) start: playFrom(t), a stop's 0.
	seekSeconds(atMs: number): number {
		return Math.min(this.window.startMs + Math.max(0, atMs), this.window.endMs) / 1000
	}

	// The trimmed part to play.
	get playWindow(): PlayWindow {
		return this.window
	}

	// The element is about to be sought by someone else.
	seeking(): void {
		this.sought = true
	}

	// Steps the volume under the fade.
	volumeBy(by: number): void {
		this.takeVolume()
		this.volume = clampVolume(this.volume + by)
		this.setVolume(this.volume * this.gain)
	}

	// Playing starts, or goes on after a pause held for a seek was dropped (no play event: it never stopped).
	resumed(): void {
		if (this.disposed) return

		this.enter()
		this.schedule()
	}

	dispose(): void {
		if (this.disposed) return

		this.disposed = true
		this.stop()

		for (const [type, listener] of this.listeners) this.element.removeEventListener(type, listener)

		this.listeners.length = 0
	}

	// One frame's work (public for the per-frame budget test): the position against the trim, the fade and the
	// bookmarks. Returns whether the medium plays on.
	tick(): boolean {
		const element = this.element

		if (this.disposed || element.paused) return false

		const window = this.window
		let ms = element.currentTime * 1000

		if (ms < this.lastMs) this.jumped(ms)

		// Before the trimmed start (a seek on the native bar, a play from 0, the element's loop): to the start.
		if (ms < window.startMs - END_SLACK_MS) {
			element.currentTime = window.startMs / 1000
			ms = window.startMs
			this.cursor.seek(ms)
		}

		this.cursor.advance(Math.min(ms, window.endMs), this.fire)
		this.lastMs = ms

		// At its own end a looping medium is left to the element's loop. A window with nothing in it does not loop.
		const loops = this.loop && window.endMs - window.startMs > END_SLACK_MS

		if (ms >= window.endMs - END_SLACK_MS && !(loops && (this.timing.trim?.endMs ?? 0) <= LOOP_TAIL_MS)) {
			if (loops) {
				element.currentTime = window.startMs / 1000
				this.lastMs = window.startMs
				this.cursor.seek(window.startMs)
				this.applyGain(window.startMs)

				return true
			}

			// A seek on the native bar past the end may still be in flight: the pause waits for it to land.
			pauseMedia(element)
			this.hooks.ended()

			return false
		}

		this.applyGain(ms)

		return true
	}

	// The position is not where playing on from the last sample would have it: the element's loop (the bookmarks up to
	// the end were still to come, and those from the start are next) or a seek (none it skipped fires).
	private jumped(ms: number): void {
		const { startMs, endMs } = this.window
		const near = Math.min(WRAP_MS, (endMs - startMs) / 2)

		if (this.loop && !this.sought && !this.element.paused && ms <= near && this.lastMs >= endMs - near) {
			this.cursor.advance(endMs, this.fire)
			this.lastMs = startMs
		} else this.lastMs = ms

		this.cursor.seek(this.lastMs)
	}

	private listen(type: string, listener: () => void): void {
		this.element.addEventListener(type, listener)
		this.listeners.push([type, listener])
	}

	// Playing starts: from the trimmed start when before it, with the bookmarks after the position still to come.
	private enter(): void {
		const ms = this.element.currentTime * 1000

		this.sought = false

		if (ms < this.window.startMs - END_SLACK_MS || ms >= this.window.endMs - END_SLACK_MS) {
			this.element.currentTime = this.window.startMs / 1000
			this.lastMs = this.window.startMs
		} else this.lastMs = ms

		// A bookmark exactly at the start fires as the medium starts there.
		this.cursor.seek(this.lastMs)
		this.cursor.advance(this.lastMs, this.fire)
		this.applyGain(this.lastMs)
	}

	private schedule(): void {
		if (this.frame >= 0 || this.disposed) return

		this.frame = this.frames.request(() => {
			this.frame = -1
			this.framesRun++

			if (this.tick()) this.schedule()
		})
	}

	private stop(): void {
		if (this.frame >= 0) this.frames.cancel(this.frame)

		this.frame = -1
	}

	private applyGain(ms: number): void {
		if (this.timing.fade === undefined) return

		this.takeVolume()
		this.gain = fadeGain(this.timing, this.window, ms)
		this.setVolume(this.volume * this.gain)
	}

	private setVolume(volume: number): void {
		if (Math.abs(this.element.volume - volume) <= VOLUME_SLACK) return

		this.element.volume = volume
		this.heard = this.element.volume
	}

	// A volume the driver did not set (the native bar's slider) is the user's: what the fade scales from now on. Compared
	// here, not on volumechange, which comes after the next frame may have written over it.
	private takeVolume(): void {
		const volume = this.element.volume

		if (Math.abs(volume - this.heard) <= VOLUME_SLACK) return

		this.volume = this.gain < MIN_GAIN ? volume : clampVolume(volume / this.gain)
		this.heard = volume
	}
}

function clampVolume(volume: number): number {
	return Math.max(0, Math.min(1, volume))
}
