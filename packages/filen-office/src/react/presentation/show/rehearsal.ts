import { MAX_AFTER_MS } from "../../../core/presentation/edit/apply/transition"
import type { DeckOp } from "../../../core/presentation/edit/ops"
import type { ShowSettings, SlideRef } from "../../../core/presentation/model"

// Rehearse Timings: how long each slide stays on stage while the speaker rehearses (the last visit of a slide is its
// time, as PowerPoint and Impress record it), with pause and repeat, and the op that keeps the timings: each slide's
// advance-after time, in whole seconds as both apps keep them, and the show set to use timings.

// A return from the end screen to the last slide shorter than this only passed through it, on the way to a slide
// before: the slide keeps the time and take it had.
export const PASSED_MS = 1000

export class RehearsalClock {
	// The slide on stage and when its time (or the clock, when paused) last started.
	private current: SlideRef | undefined
	private slideStart = 0
	// Time held while paused or before a resume: the current slide's and the whole rehearsal's.
	private slideHeld = 0
	private totalHeld = 0
	private totalStart: number
	private stopped = false
	// On the end screen: the times hold, whether paused or not, until a slide comes on stage again.
	private left = false
	// The slide on stage came back from the end screen.
	private returned = false
	private pausedAt: number | undefined
	private readonly times = new Map<SlideRef, number>()

	constructor(now: number) {
		this.totalStart = now
	}

	get paused(): boolean {
		return this.pausedAt !== undefined
	}

	get slide(): SlideRef | undefined {
		return this.current
	}

	// A slide came on stage: the one before it keeps its time. `returned`: back from the end screen to the last slide.
	show(slide: SlideRef, now: number, returned = false): void {
		if (this.stopped) return

		this.settle(now)
		this.current = slide
		this.returned = returned
		this.slideHeld = 0
		this.slideStart = now

		if (!this.left) return

		this.left = false
		this.totalStart = now
	}

	pause(now: number): void {
		if (this.stopped || this.pausedAt !== undefined) return

		this.hold(now)
		this.pausedAt = now
	}

	resume(now: number): void {
		if (this.stopped || this.pausedAt === undefined) return

		this.pausedAt = undefined
		this.slideStart = now
		this.totalStart = now
	}

	// The current slide timed again from zero; the time it had leaves the total too.
	repeat(now: number): void {
		if (this.stopped || this.left || this.current === undefined) return

		const spent = this.slideMs(now)

		this.returned = false
		this.totalHeld -= spent
		this.slideHeld = 0
		this.slideStart = now
	}

	// The show left its last slide (its end screen): nothing more is timed until a slide comes on stage again.
	leave(now: number): void {
		if (this.stopped || this.left) return

		this.settle(now)
		this.hold(now)
		this.left = true
	}

	// The show ended: nothing more is timed.
	stop(now: number): void {
		if (this.stopped) return

		this.settle(now)
		this.pause(now)
		this.stopped = true
	}

	slideMs(now: number): number {
		if (this.current === undefined) return 0

		return this.slideHeld + (this.running ? now - this.slideStart : 0)
	}

	totalMs(now: number): number {
		return Math.max(0, this.totalHeld + (this.running ? now - this.totalStart : 0))
	}

	// Each timed slide's time, rounded to whole seconds.
	timings(): ReadonlyMap<SlideRef, number> {
		const out = new Map<SlideRef, number>()

		for (const [slide, ms] of this.times) out.set(slide, Math.min(MAX_AFTER_MS, Math.round(ms / 1000) * 1000))

		return out
	}

	private get running(): boolean {
		return this.pausedAt === undefined && !this.left && !this.stopped
	}

	private hold(now: number): void {
		if (!this.running) return

		this.slideHeld += now - this.slideStart
		this.totalHeld += now - this.totalStart
	}

	private settle(now: number): void {
		if (this.current === undefined || this.stopped) return

		const ms = this.slideMs(now)

		if (!this.returned || ms >= PASSED_MS) this.times.set(this.current, ms)
	}
}

// The op keeping rehearsed timings: `first` (a recording's narration), the slides' advance times and the deck's show
// settings (`show`, when known) set to advance by them, as one step; undefined when no slide was timed.
export function rehearsedTimingsOp(
	timings: ReadonlyMap<SlideRef, number>,
	show: ShowSettings | undefined,
	first: readonly DeckOp[] = []
): DeckOp | undefined {
	if (timings.size === 0) return undefined

	const ops: DeckOp[] = [
		...first,
		{ family: "transition", kind: "setAdvance", timings: [...timings].map(([slide, afterMs]) => ({ slide, afterMs })) }
	]

	if (show !== undefined && !show.useTimings) ops.push({ family: "presentation", kind: "setShow", show: { ...show, useTimings: true } })

	return ops.length === 1 ? ops[0] : { family: "batch", kind: "batch", ops }
}

// A rehearsal time as the clock shows it: m:ss, h:mm:ss from an hour.
export function rehearsalTime(ms: number): string {
	const seconds = Math.floor(Math.max(0, ms) / 1000)
	const hours = Math.floor(seconds / 3600)
	const minutes = Math.floor((seconds % 3600) / 60)
	const rest = String(seconds % 60).padStart(2, "0")

	return hours > 0 ? `${String(hours)}:${String(minutes).padStart(2, "0")}:${rest}` : `${String(minutes)}:${rest}`
}
