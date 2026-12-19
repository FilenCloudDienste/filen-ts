import type { Transition } from "../anim/model"
import { durationOf, isInstantCut } from "../anim/presets/transitions/catalog"
import { randomTransitionKind, type TransitionOptions } from "../anim/transitions"

// A deck played as a video or an animated GIF: each slide enters with its transition (the ECMA-376 progress functions
// of core/anim/transitions.ts, sampled at the frame rate) and then stays for its own advance time, else the time
// chosen for every slide. The caller passes the transition the slideshow plays (a kind the stage does not draw resolved
// to its fallback); a kind still without a progress function plays as a fade, as transitionFrame draws it. Times are
// whole milliseconds, each frame's span from rounded start and end times, so no drift builds up.

// A transition as a video plays it.
export interface ShowTransition {
	readonly kind: string
	readonly options: TransitionOptions
	readonly durationMs: number
}

// What a slide plays in an exported show.
export interface SlideShowTiming {
	readonly transition?: ShowTransition
	// The slide's own advance time (p:transition@advTm), when it has one.
	readonly afterMs?: number
}

// A transition longer than this plays this long (a hostile file cannot make an export of endless frames).
export const MAX_TRANSITION_MS = 10_000
// A slide stays this long at most.
export const MAX_SLIDE_MS = 3_600_000
// A show runs this long at most (an export longer than this is refused, not made).
export const MAX_SHOW_MS = 7_200_000
// The time a slide without its own advance time stays by default (PowerPoint's video export default).
export const DEFAULT_SLIDE_MS = 5_000

// The transition `authored` plays as in an export: none for an instant cut; p:random as the kind `pick` (0..1) draws;
// morph as a fade of its duration.
export function showTransition(authored: Transition | undefined, pick: number): ShowTransition | undefined {
	if (authored === undefined || isInstantCut(authored)) return undefined

	const durationMs = Math.min(MAX_TRANSITION_MS, durationOf(authored))

	if (!(durationMs > 0)) return undefined

	if (authored.kind === "random" && authored.namespace === "p") return { kind: randomTransitionKind(pick), options: {}, durationMs }
	if (authored.namespace === "morph" || authored.kind === "morph") return { kind: "fade", options: {}, durationMs }

	return { kind: authored.kind, options: authored.options, durationMs }
}

// What a slide plays: `played` (the transition as the slideshow draws it, by default the authored one) with the
// authored transition's own advance time.
export function slideShowTiming(
	authored: Transition | undefined,
	pick: number,
	played: Transition | undefined = authored
): SlideShowTiming {
	const transition = showTransition(played, pick)
	const after = authored?.advance.afterMs

	return {
		...(transition === undefined ? {} : { transition }),
		...(after === undefined || !Number.isFinite(after) ? {} : { afterMs: after })
	}
}

// One frame of the show: its span [startMs, endMs), and the transition's progress (undefined: the slide at rest).
export interface ShowFrame {
	readonly startMs: number
	readonly endMs: number
	readonly progress?: number
}

// The frames of one slide starting at `startMs`: its transition sampled at `fps` (each frame at the middle of its
// span), then the slide at rest for its time, cut into frames of at most `maxStillMs` (a video's key frame spacing).
// An own advance time shorter than a frame (advTm="0": once the animations end, which an export does not play) takes
// `defaultMs` instead, so the slide is seen.
export function slideFrames(
	timing: SlideShowTiming,
	options: { readonly startMs: number; readonly fps: number; readonly defaultMs: number; readonly maxStillMs: number }
): ShowFrame[] {
	const frames: ShowFrame[] = []
	const step = 1000 / Math.max(1, options.fps)
	const transitionMs = Math.min(MAX_TRANSITION_MS, Math.max(0, timing.transition?.durationMs ?? 0))
	const count = transitionMs > 0 ? Math.max(1, Math.round(transitionMs / step)) : 0
	let at = options.startMs

	for (let k = 0; k < count; k++) {
		const endMs = options.startMs + Math.round(((k + 1) * transitionMs) / count)

		if (endMs > at) frames.push({ startMs: at, endMs, progress: (k + 0.5) / count })

		at = endMs
	}

	const own = timing.afterMs !== undefined && timing.afterMs >= step ? timing.afterMs : options.defaultMs
	const stillMs = Math.max(Math.round(step), Math.min(MAX_SLIDE_MS, Math.round(Number.isFinite(own) ? own : options.defaultMs)))
	const end = at + stillMs
	const most = Math.max(Math.round(step), Math.round(options.maxStillMs))

	while (at < end) {
		const endMs = Math.min(end, at + most)

		frames.push({ startMs: at, endMs })
		at = endMs
	}

	return frames
}
