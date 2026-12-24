import type { Transition } from "../../model"
import { transitionPreset } from "./catalog"

// A change of some fields of a slide's own transition, the rest kept: what the page sends for several slides at once
// and shows for the slide in view until its answer, and what the worker applies to each slide.

export interface TransitionPatch {
	// The kind with its options and duration (a gallery pick); the slide keeps its own advance and sound.
	readonly effect?: Pick<Transition, "kind" | "namespace" | "options" | "durationMs" | "speed">
	// Options of one kind: a slide with another has none of these.
	readonly options?: { readonly kind: string; readonly namespace: Transition["namespace"]; readonly values: Transition["options"] }
	readonly durationMs?: number
	readonly onClick?: boolean
	readonly afterMs?: number | "none"
	readonly sound?: NonNullable<Transition["sound"]> | "none"
	// Whether the slide's embedded sound repeats.
	readonly loop?: boolean
}

// Options with some changed: the source's SMIL names (an ODP's) no longer say them.
function withOptions(options: Transition["options"], values: Transition["options"]): Transition["options"] {
	return { ...Object.fromEntries(Object.entries(options).filter(([name]) => !name.startsWith("smil"))), ...values }
}

// A slide's transition with the patch's fields; `prior` itself when none of them is the slide's to change (an option of
// another kind, a duration of an instant cut, a repeat without a sound). A slide without a transition gets an instant
// cut to hold its advance or sound.
export function patchTransition(prior: Transition | undefined, patch: TransitionPatch): Transition | undefined {
	const { effect, options, durationMs, onClick, afterMs, sound, loop } = patch
	const start: Transition = prior ?? { kind: "cut", namespace: "p", options: {}, advance: { onClick: true } }
	let next = start

	if (effect !== undefined)
		next = {
			kind: effect.kind,
			namespace: effect.namespace,
			options: { ...effect.options },
			...(effect.durationMs === undefined ? {} : { durationMs: effect.durationMs }),
			...(effect.speed === undefined ? {} : { speed: effect.speed }),
			advance: start.advance,
			...(start.sound === undefined ? {} : { sound: start.sound })
		}

	if (options !== undefined && prior !== undefined && next.kind === options.kind && next.namespace === options.namespace)
		next = { ...next, options: withOptions(next.options, options.values) }

	if (durationMs !== undefined && prior !== undefined && next.kind !== "cut") {
		// The spd follows the duration.
		const { speed: _speed, ...own } = next

		next = { ...own, durationMs }
	}

	if (onClick !== undefined && onClick !== next.advance.onClick) next = { ...next, advance: { ...next.advance, onClick } }

	if (afterMs !== undefined && (afterMs === "none" ? undefined : afterMs) !== next.advance.afterMs)
		next = { ...next, advance: { onClick: next.advance.onClick, ...(afterMs === "none" ? {} : { afterMs }) } }

	if (sound === "none") {
		if (next.sound !== undefined) {
			const { sound: _sound, ...silent } = next

			next = silent
		}
	} else if (sound !== undefined) next = { ...next, sound: { ...sound } }

	if (loop !== undefined && next.sound?.kind === "embedded") next = { ...next, sound: { ...next.sound, loop } }

	if (next === start) return prior
	// The file's fallback only stands in for a kind the catalog has none for: ours takes the fields as changed.
	if (transitionPreset(next.kind, next.namespace) === undefined) return next

	const { fallback: _fallback, src: _src, ...own } = next

	return own
}
