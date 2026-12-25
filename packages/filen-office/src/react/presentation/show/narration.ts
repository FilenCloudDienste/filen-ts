import type { ShapeNode, SlideRef } from "../../../core/presentation/model"
import { PASSED_MS } from "./rehearsal"

// Record Slide Show's narration: the microphone recorded slide by slide, each slide a whole file of its own (its own
// recorder), paused and resumed with the rehearsal's timing; a slide recorded again (visited again, or Repeat) keeps
// only its last take, as its timing does. Once the microphone is gone nothing more is recorded and the takes so far
// stay. Nothing is held but the takes' compressed audio.

export interface NarrationTake {
	readonly blob: Blob
	readonly durationMs: number
}

// The recorder a take is made with (MediaRecorder; a fake in tests).
export interface TakeRecorder {
	readonly state: "inactive" | "recording" | "paused"
	start(): void
	pause(): void
	resume(): void
	stop(): void
	addEventListener(type: "dataavailable", listener: (event: { readonly data: Blob }) => void): void
	addEventListener(type: "stop" | "error", listener: () => void, options?: { readonly once?: boolean }): void
}

// A recorder of the stream the takes are recorded from, as `mimeType`; may throw when the microphone is gone.
export type MakeRecorder = (mimeType: string) => TakeRecorder

// The microphone's stream, as far as letting go of it goes.
export interface TakeStream {
	getTracks(): readonly { stop(): void }[]
}

// The containers a take is recorded in, by preference: MPEG-4 AAC (m4a), which PowerPoint plays on every platform;
// else WebM Opus, the only audio Firefox records.
const NARRATION_TYPES = ["audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/webm;codecs=opus", "audio/webm"] as const

// The type takes are recorded as here, undefined when the browser records none of them.
export function narrationType(supported: (type: string) => boolean): string | undefined {
	return NARRATION_TYPES.find(type => supported(type))
}

// The file extension of a take of `type`.
export function narrationExtension(type: string): string {
	return type.startsWith("audio/webm") ? "webm" : "m4a"
}

// A take shorter than this (a slide passed straight through) is not kept.
const MIN_TAKE_MS = 300

interface Segment {
	readonly slide: SlideRef
	readonly order: number
	readonly recorder: TakeRecorder
	readonly chunks: Blob[]
	// Back from the end screen; `passed` once left again too soon to count as a visit.
	readonly returned: boolean
	passed: boolean
	// Recorded time before the last resume; `since` is when recording last started (undefined while paused).
	held: number
	since: number | undefined
	discarded: boolean
}

export class NarrationRecorder {
	private current: Segment | undefined
	private paused = false
	private stopped = false
	private next = 0
	private readonly pending = new Set<Promise<void>>()
	private readonly takes = new Map<SlideRef, NarrationTake>()
	// Per slide, the order of its latest segment that ended.
	private readonly latest = new Map<SlideRef, number>()
	private readonly stream: TakeStream
	private readonly make: MakeRecorder
	// The time now, as the callers pass it.
	private readonly clock: () => number
	// The recorder's type, and the takes' (without its codecs).
	private readonly mimeType: string
	private readonly type: string

	constructor(stream: TakeStream, mimeType: string, make: MakeRecorder, clock: () => number = () => performance.now()) {
		this.stream = stream
		this.make = make
		this.clock = clock
		this.type = mimeType.split(";")[0] ?? mimeType
		this.mimeType = mimeType
	}

	// A slide came on stage: the slide before it keeps its take, this one is recorded. `returned`: back from the end
	// screen to the last slide.
	slide(slide: SlideRef, now: number, returned = false): void {
		if (this.stopped) return

		this.close(now)
		this.open(slide, now, returned)
	}

	// The show left its slides (its end screen): nothing more is recorded until a slide comes on stage again.
	leave(now: number): void {
		if (!this.stopped) this.close(now)
	}

	pause(now: number): void {
		if (this.stopped || this.paused) return

		this.paused = true

		const segment = this.current

		if (segment === undefined) return
		if (segment.since !== undefined) segment.held += now - segment.since

		segment.since = undefined

		if (segment.recorder.state === "recording") segment.recorder.pause()
	}

	resume(now: number): void {
		if (this.stopped || !this.paused) return

		this.paused = false

		const segment = this.current

		if (segment === undefined) return

		segment.since = now

		if (segment.recorder.state === "paused") segment.recorder.resume()
	}

	// The current slide recorded again from the start: its take so far is dropped, unless none can be recorded again.
	repeat(now: number): void {
		const segment = this.current

		if (this.stopped || segment === undefined || !this.open(segment.slide, now)) return

		segment.discarded = true

		if (segment.recorder.state !== "inactive") segment.recorder.stop()
	}

	// Recording ends: the microphone is let go of; resolves with each slide's last take.
	async stop(now: number): Promise<ReadonlyMap<SlideRef, NarrationTake>> {
		if (!this.stopped) {
			this.close(now)
			this.stopped = true
			this.release()
		}

		await Promise.all(this.pending)

		const out = new Map<SlideRef, NarrationTake>()

		for (const [slide, take] of this.takes) out.set(slide, { blob: take.blob, durationMs: take.durationMs })

		return out
	}

	// Recording ends and nothing is kept (once stopped, what stop resolves with stays).
	discard(): void {
		if (this.stopped) return

		const segment = this.current

		this.stopped = true
		this.current = undefined

		if (segment !== undefined) {
			segment.discarded = true

			if (segment.recorder.state !== "inactive") segment.recorder.stop()
		}

		this.takes.clear()
		this.latest.clear()
		this.release()
	}

	private release(): void {
		for (const track of this.stream.getTracks()) track.stop()
	}

	// A recorder already recording (or paused, with the rehearsal); undefined when none starts, as start() throws once
	// the microphone's track ended.
	private record(): TakeRecorder | undefined {
		try {
			const recorder = this.make(this.mimeType)

			recorder.start()

			if (this.paused) recorder.pause()

			return recorder
		} catch {
			return undefined
		}
	}

	// Records `slide` from now on; false when no recorder starts, which leaves the current segment and every take alone.
	private open(slide: SlideRef, now: number, returned = false): boolean {
		const recorder = this.record()

		if (recorder === undefined) return false

		const segment: Segment = {
			slide,
			order: this.next++,
			recorder,
			chunks: [],
			returned,
			passed: false,
			held: 0,
			since: this.paused ? undefined : now,
			discarded: false
		}
		const done = new Promise<void>(resolve => {
			recorder.addEventListener("dataavailable", event => {
				if (event.data.size > 0) segment.chunks.push(event.data)
			})
			recorder.addEventListener(
				"stop",
				() => {
					// The browser ends a take itself when the microphone goes.
					this.end(segment, this.clock())
					this.keep(segment)
					resolve()
				},
				{ once: true }
			)
			// A recorder that failed records nothing: the visit still decides the slide's take (none).
			recorder.addEventListener(
				"error",
				() => {
					segment.discarded = true
					this.keep(segment)
					resolve()
				},
				{ once: true }
			)
		})

		this.pending.add(done)
		void done.then(() => this.pending.delete(done))
		this.current = segment

		return true
	}

	private close(now: number): void {
		const segment = this.current

		if (segment === undefined) return

		this.current = undefined
		this.end(segment, now)

		if (segment.recorder.state !== "inactive") segment.recorder.stop()
	}

	// A segment's recorded time ends at `now`, unless it already ended.
	private end(segment: Segment, now: number): void {
		if (segment.since !== undefined) segment.held += now - segment.since

		segment.since = undefined
		segment.passed = segment.returned && segment.held < PASSED_MS
	}

	// A segment ended: as the slide's latest visit it decides the slide's take, kept or (repeated, too short, empty)
	// none, so an earlier visit's take never outlives a later one.
	private keep(segment: Segment): void {
		// Takes stop in the order they were made; a later visit wins whatever order their events come in.
		if (segment.passed || (this.latest.get(segment.slide) ?? -1) > segment.order) return

		this.latest.set(segment.slide, segment.order)

		const blob =
			segment.discarded || segment.held < MIN_TAKE_MS || segment.chunks.length === 0
				? undefined
				: new Blob(segment.chunks, { type: this.type })

		segment.chunks.length = 0

		if (blob !== undefined && blob.size > 0) this.takes.set(segment.slide, { blob, durationMs: Math.round(segment.held) })
		else this.takes.delete(segment.slide)
	}
}

// Audio shows as an icon of this many EMU (half an inch), as PowerPoint inserts it.
const NARRATION_ICON_EMU = 457_200

// A narration's shape: its icon in the slide's bottom-right corner (hidden in the show while it does not play).
export function narrationShape(slide: { readonly cx: number; readonly cy: number }, name: string): ShapeNode {
	const size = Math.min(NARRATION_ICON_EMU, slide.cx, slide.cy)

	return {
		id: 0,
		name,
		hidden: false,
		kind: "pic",
		xfrm: { x: slide.cx - size, y: slide.cy - size, cx: size, cy: size, rot: 0, flipH: false, flipV: false },
		alt: { descr: name }
	}
}
