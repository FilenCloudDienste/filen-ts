import { cancelHeldPause, hasHeldPause, pauseMedia } from "@filen/shared/heldPause"
import type { LayerState } from "../../../core/anim/model"
import type { SlideLayer, SlideMediaInfo } from "../../../core/presentation/output"
import type { MediaRefusal, PresentationSessionApi } from "../../../dom/presentation/protocol"
import { MediaTimingDriver, noteMediaDuration } from "./mediaTiming"
import type { ShowMediaControl, ShowMediaEvents, ShowMediaHandle, ShowMediaMount, ShowSoundHandle } from "./stage"

// A medium on a slide as a native <video>/<audio> over its layer, for the show and the editor's canvas alike. The
// layer's bitmap beneath is the poster: the element is transparent until it has a frame, and nothing is fetched until
// the medium is first played (the stream URL is asked for then, and released with the element). Native controls show
// while the pointer is over the box, for a sound only on a box with room for them. A format the element cannot play
// goes through the page's remux fallback when it has one (the web's MediaSource path, fed by the same range port), else
// the box says so. Linked media are never fetched: an http(s) target is offered as a link the page opens through its
// link policy.

// The sampled command, and the toggle a togglePause call (PowerPoint's click trigger on a medium) gives.
export type MediaCommand = NonNullable<LayerState["media"]> | { readonly command: "toggle"; readonly atMs?: number }

// What the page provides: a stream URL for a medium (media(part, port) registered with its service worker), and a
// player for formats the element cannot decode.
export interface ShowMediaStreams {
	url(
		session: PresentationSessionApi,
		media: SlideMediaInfo
	): Promise<
		| { readonly kind: "url"; readonly url: string; release(): void }
		| { readonly kind: "refused"; readonly reason: MediaRefusal["reason"] }
	>
	remux?(session: PresentationSessionApi, media: SlideMediaInfo, element: HTMLMediaElement): Promise<MediaRemux | undefined>
	// Opens a linked medium's web address (the page's link policy decides; never fetched here).
	openLink?(href: string): void
	// Calls `listener` with a deflated medium's preparation progress (0..1, the worker's "media" notices) until the
	// returned unsubscribe; 1 when it can be played. `stopped` is called when the preparation ended without the medium
	// (a read failed, a damaged entry): asking for the stream again starts another.
	prepared?(media: SlideMediaInfo, listener: (progress: number) => void, stopped?: () => void): () => void
}

export interface MediaRemux {
	play(): Promise<void>
	seek(seconds: number): void
	dispose(): void
}

export interface ShowMediaLabels {
	readonly openLink: string
	// undefined: the page shows the preparation itself (onStatus).
	readonly preparing: string | undefined
	// "Preparing media (n %)".
	readonly preparingProgress?: (percent: number) => string
	readonly unplayable: string
	readonly unavailable: string
}

export type ShowMediaStatus = "idle" | "loading" | "playing" | "paused" | "ended" | "preparing" | "unplayable" | "unavailable" | "linked"

export interface ShowMediaOptions {
	readonly labels: ShowMediaLabels
	// Native controls on hover (the show); false keeps them always shown once loaded (the editor's canvas).
	readonly hoverControls?: boolean
	readonly onStatus?: (shape: number, status: ShowMediaStatus) => void
}

const WEB_LINK = /^https?:\/\//iu
// The height of a native media control bar at the element's bottom (every engine's is under it).
const CONTROL_BAR_PX = 48
// The least side of a sound's box that shows its bar on hover. Chromium's bar is 54 px high and has no play button under
// 100 px of width, so on a smaller icon it would lie under the pointer and take the click that pauses the sound.
const AUDIO_BAR_BOX_PX = 120
// The least height of a video's box that shows its bar under the press that starts it. Chromium's panel takes presses on
// the lowest 75 px or so of the picture, on a lower box its middle too: the press that should pause it would be lost.
const VIDEO_BAR_BOX_PX = 180
const BOOKMARK_SLACK_MS = 250
// How long after its slide entered a transition sound that had to be prepared still starts.
const SOUND_LATE_MS = 2000
const BOX_STYLE = "position:absolute;inset:0;width:100%;height:100%"
const VIDEO_STYLE = `${BOX_STYLE};object-fit:contain;background:transparent`
// Play Full Screen (p:video fullScrn): over the whole slide, letterboxed on black.
const FULL_STYLE = `${BOX_STYLE};object-fit:contain;background:#000`
// A chip over the poster (in the slide's own colours whatever the app's theme: it sits on the slide).
const CHIP_STYLE =
	"position:absolute;left:8px;bottom:8px;max-width:calc(100% - 16px);padding:4px 8px;border:0;border-radius:6px;background:rgba(0,0,0,0.72);color:#fff;font:500 12px/16px system-ui,sans-serif"

// Containers no browser's media sniffing recognises (it matches MP4, WebM, Ogg, MP3, WAV and the like: WHATWG MIME
// Sniffing, "rules for sniffing audio and video"): Windows Media (ASF, WMV, WMA) and AVI.
const UNSNIFFED = /^(?:video|audio)\/(?:x-ms-(?:asf|wmv|wma|wm|wmx|wvx)|x-msvideo|avi|msvideo)$/iu

// Whether the element may play the medium itself: false only when it says it cannot play the declared type and no
// sniffing of the bytes could change that. A request for such a medium is certain to fail, and Firefox abandons it
// under the service worker that answers it, which it logs as a failed load of ''.
function playsDirectly(element: HTMLMediaElement, contentType: string): boolean {
	return !UNSNIFFED.test(contentType.split(";")[0]?.trim() ?? "") || element.canPlayType(contentType) !== ""
}

// Whether the element plays on its own: not one asked to pause while a seek is in flight (@filen/shared/heldPause), which
// still plays until the seek lands, so a toggle then plays on rather than asking for the same pause again.
function playsOn(element: HTMLMediaElement): boolean {
	return !element.paused && !element.ended && !hasHeldPause(element)
}

function noteElement(document: Document, text: string): HTMLElement {
	const note = document.createElement("div")

	note.className = "fo-show-media-note"
	note.style.cssText = CHIP_STYLE
	note.setAttribute("role", "status")
	note.textContent = text

	return note
}

// Whether a layer's box has room for its medium's bar under a pointer that presses it to play and pause.
function fitsBar(layer: SlideLayer, kind: SlideMediaInfo["kind"]): boolean {
	const { width, height } = layer.drawing

	return kind === "video" ? height >= VIDEO_BAR_BOX_PX : width >= AUDIO_BAR_BOX_PX && height >= AUDIO_BAR_BOX_PX
}

// Follows a medium's preparation until it is ready or ended without the medium (one of the two is told, once). Answers
// what leaves it early; undefined when it is over already, or the page tells no preparation.
function followPreparation(
	streams: ShowMediaStreams,
	media: SlideMediaInfo,
	events: { progress?(progress: number): void; ready(): void; stopped(): void }
): (() => void) | undefined {
	// It may be over before the subscription is returned.
	const state: { over: boolean; unsubscribe?: () => void } = { over: false }
	const leave = (): void => {
		state.over = true
		state.unsubscribe?.()
		delete state.unsubscribe
	}
	const unsubscribe = streams.prepared?.(
		media,
		progress => {
			if (state.over) return

			if (progress < 1) {
				events.progress?.(progress)

				return
			}

			leave()
			events.ready()
		},
		() => {
			if (state.over) return

			leave()
			events.stopped()
		}
	)

	if (unsubscribe === undefined) return undefined

	if (state.over) {
		unsubscribe()

		return undefined
	}

	state.unsubscribe = unsubscribe

	return leave
}

// One mounted medium.
class MountedMedia implements ShowMediaHandle {
	private readonly box: HTMLElement
	private readonly layer: SlideLayer
	private readonly media: SlideMediaInfo
	private readonly session: PresentationSessionApi | undefined
	private readonly events: ShowMediaEvents
	private readonly streams: ShowMediaStreams
	private readonly options: ShowMediaOptions
	private readonly shape: number
	private element: HTMLMediaElement | undefined
	private stream: { release(): void } | undefined
	private remux: MediaRemux | undefined
	// The medium's trim, fade and bookmarks while its element lives (react/presentation/show/mediaTiming.ts).
	private timing: MediaTimingDriver | undefined
	private loading: Promise<boolean> | undefined
	private note: HTMLElement | undefined
	private released = false
	// The preparation progress subscription while the medium is preparing.
	private preparing: (() => void) | undefined
	// The stream was asked for again once after a network error (an idle service worker dropped its registration).
	private reopened = false
	// What the last command asked for, applied once the element can play.
	private wanted: { playing: boolean; atMs?: number } = { playing: false }
	// Hide While Not Playing (p:cMediaNode showWhenStopped="0", the show only): the poster bitmaps it hides with the box.
	// Absent when none is its own (its group's bitmap draws it): the poster stays, and the box takes the click on it.
	private readonly posters: readonly HTMLElement[] | undefined
	// Play Full Screen (a video's fullScrn, the show only), and whether the element is over the slide now.
	private readonly fullScreen: boolean
	private filling = false
	// The pointer is over a box that shows the controls on hover, from before the element is there: its first play is a
	// press on the box.
	private hovered = false
	// Whether the element played on at the press a click may follow.
	private pressed: boolean | undefined

	constructor(
		box: HTMLElement,
		layer: SlideLayer,
		media: SlideMediaInfo,
		session: PresentationSessionApi | undefined,
		events: ShowMediaEvents,
		streams: ShowMediaStreams,
		options: ShowMediaOptions
	) {
		this.box = box
		this.layer = layer
		this.media = media
		this.session = session
		this.events = events
		this.streams = streams
		this.options = options
		this.shape = layer.shape.id

		const show = options.hoverControls !== false
		const playback = media.playback

		this.fullScreen = show && media.kind === "video" && media.part !== undefined && playback?.fullScreen === true

		// A linked medium never plays here, so it stays shown (its link with it).
		if (show && media.part !== undefined && playback?.hideWhenStopped === true) {
			const posters = box.parentElement?.querySelectorAll<HTMLElement>(
				`canvas.fo-show-bitmap[data-fo-show-shape="${String(this.shape)}"]`
			)

			if (posters !== undefined && posters.length > 0) this.posters = Array.from(posters)
		}

		if (media.part === undefined) this.linked()
		else {
			this.shown(false)

			if (show && (media.kind === "video" || fitsBar(layer, media.kind))) {
				box.addEventListener("pointerenter", () => {
					this.hover(true)
				})
				box.addEventListener("pointerleave", () => {
					this.hover(false)
				})
			}
		}
	}

	private hover(on: boolean): void {
		this.hovered = on

		// Over the slide (Play Full Screen) the element's own hover decides: WebKit may report the box's leave after the
		// element's enter.
		if (this.element !== undefined && !this.filling) this.element.controls = on
	}

	// Whether the medium shows (Hide While Not Playing; otherwise always).
	private shown(visible: boolean): void {
		if (this.posters === undefined) return

		this.box.style.visibility = visible ? "" : "hidden"

		// Opacity, not visibility: the stage's DOM paint and tints own the bitmaps' visibility.
		for (const poster of this.posters) poster.style.opacity = visible ? "" : "0"
	}

	// Play Full Screen: the element over the whole slide while it plays, back in its box otherwise. Moved within the
	// document in one task, so it keeps playing (HTML's pause on removal checks once the task is done).
	private fill(on: boolean): void {
		const element = this.element

		if (!this.fullScreen || element === undefined || on === this.filling) return

		const host = on ? this.box.closest<HTMLElement>("[data-fo-show-slide]") : this.box

		if (host === null) return

		this.filling = on
		element.style.cssText = on ? FULL_STYLE : VIDEO_STYLE
		host.append(element)

		// Back in its box, the box's hover decides again.
		if (!on) element.controls = this.hovered
	}

	command(command: MediaCommand): void {
		if (this.released) return

		switch (command.command) {
			case "play":
			case "resume":
				this.wanted = { playing: true, ...(command.atMs === undefined ? {} : { atMs: command.atMs }) }
				break
			case "pause":
				this.wanted = { playing: false }
				break
			case "stop":
				this.wanted = { playing: false, atMs: 0 }
				break
			case "seek":
				this.wanted = { playing: this.wanted.playing, atMs: command.atMs ?? 0 }
				break
			case "toggle":
				this.wanted = { playing: !this.isPlaying() }
				break
		}

		void this.apply()
	}

	// Playing, or asked to play and still loading.
	private isPlaying(): boolean {
		const element = this.element

		return element === undefined ? this.wanted.playing && this.loading !== undefined : playsOn(element)
	}

	playing(): boolean {
		return !this.released && this.isPlaying()
	}

	// Only on an element that has loaded: the keys never fetch a medium.
	control(control: ShowMediaControl): void {
		const element = this.element

		if (this.released || element === undefined) return

		switch (control.kind) {
			case "mute":
				element.muted = !element.muted
				return
			case "volumeBy":
				if (this.timing !== undefined) this.timing.volumeBy(control.by)
				else element.volume = Math.max(0, Math.min(1, element.volume + control.by))
				return
			case "seekBy":
				this.seekTo(element.currentTime * 1000 + control.ms)
				return
			case "bookmark": {
				const bookmarks = this.media.timing?.bookmarks ?? []
				const at = element.currentTime * 1000
				// Past one within the slack, so a press at a bookmark goes to the one after (or before) it.
				const target =
					control.direction > 0
						? bookmarks.find(bookmark => bookmark.timeMs > at + BOOKMARK_SLACK_MS)
						: bookmarks.findLast(bookmark => bookmark.timeMs < at - BOOKMARK_SLACK_MS)

				if (target !== undefined) this.seekTo(target.timeMs)
			}
		}
	}

	// An element position (ms from the medium's start), kept within the part that plays.
	private seekTo(ms: number): void {
		const element = this.element

		if (element === undefined) return

		const window = this.timing?.playWindow
		const endMs = window?.endMs ?? (Number.isFinite(element.duration) ? element.duration * 1000 : Number.POSITIVE_INFINITY)
		const seconds = Math.max(window?.startMs ?? 0, Math.min(ms, endMs)) / 1000

		this.timing?.seeking()

		if (this.remux !== undefined) this.remux.seek(seconds)
		else element.currentTime = seconds
	}

	click(): void {
		if (this.released) return

		if (this.media.part === undefined) {
			const href = this.media.external

			if (href !== undefined && WEB_LINK.test(href)) this.streams.openLink?.(href)

			return
		}

		const element = this.element
		const playing = element !== undefined && playsOn(element)

		this.command({ command: playing ? "pause" : "play" })
	}

	release(): void {
		if (this.released) return

		this.released = true
		this.timing?.dispose()
		this.timing = undefined
		this.remux?.dispose()
		this.remux = undefined

		const element = this.element

		// Paused, unlinked and dropped: its stream is released below, so no range request follows. No load() over the
		// emptied source (Firefox logs it as a failed load of ''). A pause asked for mid-seek is held, not dropped: the
		// element keeps its loaded resource, and a lost pause would let it play on detached.
		if (element !== undefined) {
			pauseMedia(element)
			element.removeAttribute("src")
			element.remove()
		}

		this.element = undefined
		this.stream?.release()
		this.stream = undefined
		this.preparing?.()
		this.preparing = undefined
		this.note?.remove()
	}

	private status(status: ShowMediaStatus): void {
		// Stopped: idle, paused or ended. A notice (preparing, unplayable) shows on the medium.
		this.shown(status !== "idle" && status !== "paused" && status !== "ended")
		this.fill(status === "playing")
		this.options.onStatus?.(this.shape, status)
	}

	private say(text: string | undefined): void {
		this.note?.remove()
		this.note = text === undefined ? undefined : noteElement(this.box.ownerDocument, text)

		if (this.note !== undefined) this.box.append(this.note)
	}

	private linked(): void {
		const href = this.media.external

		this.status("linked")

		if (href === undefined || !WEB_LINK.test(href) || this.streams.openLink === undefined) return

		const button = this.box.ownerDocument.createElement("button")

		button.type = "button"
		button.className = "fo-show-media-link"
		button.style.cssText = `${CHIP_STYLE};cursor:pointer;pointer-events:auto`
		button.textContent = this.options.labels.openLink
		button.title = href
		button.addEventListener("click", event => {
			event.stopPropagation()
			this.streams.openLink?.(href)
		})
		this.box.append(button)
	}

	// The element with its stream, made on first use; false when the medium cannot play.
	private load(): Promise<boolean> {
		this.loading ??= this.open()

		return this.loading
	}

	private async open(): Promise<boolean> {
		const session = this.session

		if (session === undefined || this.media.part === undefined) return false

		this.status("loading")

		const stream = await this.streams.url(session, this.media).catch(() => ({ kind: "refused" as const, reason: "notFound" as const }))

		if (this.released) {
			if (stream.kind === "url") stream.release()

			return false
		}

		if (stream.kind === "refused") {
			// Preparing: the index of a deflated medium is being built; the play goes on once it is (or the next play
			// asks again).
			if (stream.reason === "preparing") {
				this.loading = undefined
				this.say(this.options.labels.preparing)
				this.status("preparing")
				this.watchPreparation()
			} else {
				this.say(this.options.labels.unavailable)
				this.status("unavailable")
			}

			return false
		}

		this.say(undefined)
		this.stream = stream

		const document = this.box.ownerDocument
		const element = document.createElement(this.media.kind === "video" ? "video" : "audio")

		element.className = "fo-show-media"
		element.style.cssText = this.media.kind === "video" ? VIDEO_STYLE : "position:absolute;left:0;right:0;bottom:0;width:100%"
		element.preload = "metadata"
		// Its length, for the Trim dialog (no second load of the medium to learn it).
		element.addEventListener("loadedmetadata", () => {
			if (this.media.part !== undefined) noteMediaDuration(session, this.media.part, element.duration)
		})
		// Under the press that starts it only where the next press still pauses it; else once the pointer comes back.
		element.controls = this.options.hoverControls === false || (this.hovered && fitsBar(this.layer, this.media.kind))

		// The file's playback options (p:cMediaNode vol and mute, the media node's repeat).
		const playback = this.media.playback

		const volume = Math.max(0, Math.min(1, (playback?.volume ?? 100_000) / 100_000))

		element.volume = volume
		element.muted = playback?.mute === true
		element.setAttribute("playsinline", "")

		element.loop = playback?.loop === true

		// A trim, fade or bookmarks: the driver keeps the loop within the trimmed part.
		if (this.media.timing !== undefined)
			this.timing = new MediaTimingDriver(
				element,
				this.media.timing,
				{
					bookmark: name => {
						this.events.bookmark(name)
					},
					ended: () => {
						this.wanted = { playing: false }
						this.status("ended")
						this.events.ended()
					}
				},
				{ loop: playback?.loop === true, volume }
			)

		// Over the slide (Play Full Screen) it is out of its box, so its own hover shows the bar.
		if (this.fullScreen) {
			element.addEventListener("pointerenter", () => {
				element.controls = true
			})
			element.addEventListener("pointerleave", () => {
				if (this.filling) element.controls = false
			})
		}

		// Presses on it are its own: the stage's click (advance) must not see them. A press on the picture plays or
		// pauses it, as PowerPoint's click trigger on a medium does; one on its native control bar is the bar's.
		element.addEventListener("click", event => {
			event.stopPropagation()

			const pressed = this.pressed

			this.pressed = undefined

			if (this.media.kind !== "video") return
			if (element.controls && (event as MouseEvent).clientY >= element.getBoundingClientRect().bottom - CONTROL_BAR_PX) return

			event.preventDefault()

			// WebKit's play button in the middle of the picture took the click first: it plays or pauses already.
			if (pressed === undefined || playsOn(element) === pressed) this.click()
		})
		element.addEventListener("pointerdown", event => {
			event.stopPropagation()
			this.pressed = playsOn(element)
		})
		element.addEventListener("ended", () => {
			this.wanted = { playing: false }
			this.status("ended")
			this.events.ended()
		})
		element.addEventListener("play", () => this.status("playing"))
		element.addEventListener("pause", () => {
			if (!element.ended) this.status("paused")
		})
		element.addEventListener("error", () => {
			void this.failed(element)
		})
		this.box.append(element)
		this.element = element

		// A medium it cannot decode is not asked for at all: the page's remux, else the notice.
		if (!playsDirectly(element, this.media.contentType)) {
			this.stream?.release()
			this.stream = undefined

			return this.remuxed(element)
		}

		element.src = stream.url

		return true
	}

	// The page's remux plays the medium through `element`; false (with the notice) when there is none or it cannot.
	private async remuxed(element: HTMLMediaElement): Promise<boolean> {
		const remux =
			this.streams.remux === undefined || this.session === undefined
				? undefined
				: await this.streams.remux(this.session, this.media, element).catch(() => undefined)

		if (this.released) {
			remux?.dispose()

			return false
		}

		if (remux === undefined) {
			this.say(this.options.labels.unplayable)
			this.status("unplayable")

			return false
		}

		this.remux = remux

		return true
	}

	// Follows the preparation: its progress on the chip, and the play asked for once it is done. One that ended without
	// the medium says so and leaves it to the next play to ask again.
	private watchPreparation(): void {
		if (this.preparing !== undefined) return

		this.preparing = followPreparation(this.streams, this.media, {
			progress: progress => {
				const label = this.options.labels.preparingProgress

				this.say(label === undefined ? this.options.labels.preparing : label(Math.floor(progress * 100)))
			},
			ready: () => {
				this.preparing = undefined
				void this.apply()
			},
			stopped: () => {
				this.preparing = undefined
				this.wanted = { playing: false }
				this.say(this.options.labels.unavailable)
				this.status("unavailable")
			}
		})
	}

	// A network error on a stream that played: the service worker may have dropped its registration while idle, so
	// the stream is asked for once more and the element resumes where it was.
	private async reopen(element: HTMLMediaElement): Promise<boolean> {
		const session = this.session

		if (this.reopened || this.stream === undefined || session === undefined) return false

		this.reopened = true

		const at = element.currentTime

		this.stream.release()
		this.stream = undefined

		const stream = await this.streams.url(session, this.media).catch(() => ({ kind: "refused" as const }))

		if (this.released || stream.kind !== "url") {
			if (stream.kind === "url") stream.release()

			return false
		}

		this.stream = stream
		// A new source: a pause held for the old one's seek is not this one's (the load leaves it paused).
		cancelHeldPause(element)
		element.src = stream.url
		element.currentTime = at

		if (this.wanted.playing) await element.play().catch(() => undefined)

		return true
	}

	// The element could not decode the medium: the page's remux path, else a notice.
	private async failed(element: HTMLMediaElement): Promise<void> {
		if (element.error?.code === 2 && (await this.reopen(element))) return
		if (this.released) return

		const unsupported = element.error?.code === 4

		if (!unsupported || this.remux !== undefined || this.streams.remux === undefined || this.session === undefined) {
			this.say(this.options.labels.unplayable)
			this.status("unplayable")

			return
		}

		cancelHeldPause(element)
		element.removeAttribute("src")
		this.stream?.release()
		this.stream = undefined

		if (await this.remuxed(element)) void this.apply()
	}

	private async apply(): Promise<void> {
		const wanted = this.wanted

		if (!wanted.playing && this.element === undefined) return
		if (!(await this.load()) || this.released) return

		const element = this.element

		if (element === undefined || wanted !== this.wanted) return

		if (wanted.atMs !== undefined) {
			// From the trimmed start: playFrom(t) and a stop's 0 are positions in the part that plays.
			const seconds = this.timing?.seekSeconds(wanted.atMs) ?? wanted.atMs / 1000

			this.timing?.seeking()

			if (this.remux !== undefined) this.remux.seek(seconds)
			else element.currentTime = seconds

			this.wanted = { playing: wanted.playing }
		}

		// A seek just made (a stop's 0, playFrom) is in flight: the pause waits for it to land (@filen/shared/heldPause).
		if (!wanted.playing) {
			pauseMedia(element)

			return
		}

		// Playing asked for after a pause still held: the pause is dropped and the element, which never stopped, plays on
		// with no play event, so the trim driver is told.
		if (cancelHeldPause(element)) this.timing?.resumed()

		try {
			await (this.remux?.play() ?? element.play())
		} catch {
			// Autoplay refused (no user activation yet) or interrupted by a later command: the controls stay.
		}
	}
}

class InertMedia implements ShowMediaHandle {
	command(): void {}
	click(): void {}
	release(): void {}
}

// The mount the show's player (and the editor's media frame) takes: one MountedMedia per media layer.
export function showMediaMount(streams: ShowMediaStreams, options: ShowMediaOptions): ShowMediaMount {
	return {
		mount(box, layer, session, events) {
			const media = layer.media

			if (media === undefined) return new InertMedia()

			return new MountedMedia(box, layer, media, session, events, streams, options)
		},
		sound: (session, sound) => transitionSound(streams, session, sound)
	}
}

// A transition sound: an <audio> element off the page over the medium's stream (the same range path as a medium on a
// slide), let go when it ends (unless looped) or is stopped. One still being prepared is asked for once more when it is
// ready, and started if its transition is not long over (a loop plays on over the next slides, so it still starts). One
// that cannot be streamed stays silent.
function transitionSound(
	streams: ShowMediaStreams,
	session: PresentationSessionApi,
	sound: { readonly part: string; readonly loop: boolean }
): ShowSoundHandle {
	const media: SlideMediaInfo = { kind: "audio", part: sound.part, contentType: "audio/wav" }
	const asked = performance.now()
	let stopped = false
	let element: HTMLAudioElement | undefined
	let stream: { release(): void } | undefined
	// Leaves the preparation while it is waited for.
	let preparing: (() => void) | undefined
	const stop = (): void => {
		stopped = true
		preparing?.()
		preparing = undefined

		// Off the page nothing else pauses it: a pause lost while a loop seeks back to 0 would leave it playing.
		if (element !== undefined) {
			pauseMedia(element)
			element.removeAttribute("src")
		}

		stream?.release()
		stream = undefined
		element = undefined
	}

	const start = async (waited: boolean): Promise<void> => {
		const result = await streams.url(session, media)

		if (result.kind !== "url") {
			if (result.reason !== "preparing" || waited || stopped) return

			preparing = followPreparation(streams, media, {
				ready: () => {
					preparing = undefined

					if (sound.loop || performance.now() - asked <= SOUND_LATE_MS) void start(true)
				},
				stopped: () => {
					preparing = undefined
				}
			})

			return
		}

		if (stopped) {
			result.release()

			return
		}

		const audio = globalThis.document.createElement("audio")

		stream = result
		element = audio
		audio.loop = sound.loop
		audio.src = result.url
		audio.addEventListener("ended", stop, { once: true })
		void audio.play().catch(() => undefined)
	}

	void start(false)

	return {
		stop,
		leave: () => {
			if (element === undefined && !sound.loop) stop()
		}
	}
}
