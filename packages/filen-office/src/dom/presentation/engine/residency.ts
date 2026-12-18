import type { SlideRef } from "../../../core/presentation/model"
import type { EngineSession } from "../engine"
import { deckTurnsIdle } from "../save"
import { pptxParts } from "./open/pptx"

// The parsed slides a pptx session keeps: renders, thumbnails, exports and find parse slides as they reach them, and
// the least recently used beyond RESIDENT_SLIDES are let go of (the parts' release: the node, its notes and their XML),
// to be parsed again when next asked for. A slide the session's edits named (a step touched it or its notes, or it was
// proved) is kept for good: the history's ops and fingerprints read its model. A slide (or its notes) a call is still
// using (holdSlide: a render from its preparing to its answer, find or text until the slide's notes are read) is
// skipped, whatever the calls running beside it read meanwhile, and let go of by a later use once no call holds it.
// Nothing is let go of while a turn of the deck (a command, a save's snapshot, a conversion) is queued or running, or
// a save is in its cycle.

// More than one render call's window (MAX_RENDER_REFS), so a call's own slides are seldom parsed twice.
export const RESIDENT_SLIDES = 96

interface Residency {
	// Slides parsed through use(), least recently used first.
	readonly recent: Set<SlideRef>
	readonly pinned: Set<SlideRef>
	// Slides (or notes) calls are using now, by how many.
	readonly held: Map<SlideRef, number>
	readonly listeners: Set<(ref: SlideRef, notes: SlideRef | undefined) => void>
}

const residencies = new WeakMap<EngineSession, Residency>()

function residencyOf(session: EngineSession): Residency {
	const held = residencies.get(session)

	if (held !== undefined) return held

	const residency: Residency = { recent: new Set(), pinned: new Set(), held: new Map(), listeners: new Set() }

	residencies.set(session, residency)
	session.onClose(() => {
		residency.recent.clear()
		residency.pinned.clear()
		residency.held.clear()
		residency.listeners.clear()
		residencies.delete(session)
	})

	return residency
}

// Slides (or notes) the session's edits hold: never let go of.
export function pinSlides(session: EngineSession, refs: Iterable<SlideRef>): void {
	const residency = residencyOf(session)

	for (const ref of refs) {
		residency.pinned.add(ref)
		residency.recent.delete(ref)
	}
}

// A release with nothing held (a deck whose slides are never let go of).
const noop = (): undefined => undefined

// `ref` (a slide or notes) kept parsed, with what the view read ahead for it, until the returned release is called
// (once; again does nothing).
export function holdSlide(session: EngineSession, ref: SlideRef): () => void {
	if (pptxParts(session.deck) === undefined) return noop

	const held = residencyOf(session).held
	let done = false

	held.set(ref, (held.get(ref) ?? 0) + 1)

	return () => {
		if (done) return

		done = true

		const count = (held.get(ref) ?? 0) - 1

		if (count > 0) held.set(ref, count)
		else held.delete(ref)
	}
}

// Told each slide let go of, with its notes (the view drops what it read ahead for them).
export function onSlideReleased(session: EngineSession, listener: (ref: SlideRef, notes: SlideRef | undefined) => void): void {
	residencyOf(session).listeners.add(listener)
}

// Whether a call is using `ref` or its notes now.
function inUse(session: EngineSession, residency: Residency, ref: SlideRef): boolean {
	if (residency.held.size === 0) return false
	if (residency.held.has(ref)) return true

	const notes = session.deck.nodes.get(ref)?.notes

	return notes !== undefined && residency.held.has(notes)
}

function releasable(session: EngineSession, residency: Residency, ref: SlideRef): boolean {
	const node = session.deck.nodes.get(ref)

	if (node?.kind !== "slide" || residency.pinned.has(ref)) return false
	if (node.notes !== undefined && residency.pinned.has(node.notes)) return false

	// Only a node read from the package's own part for it parses again the same (never one an op made).
	return pptxParts(session.deck)?.refOf(node.part) === ref
}

// A slide parsed and used now: the most recently used, and the least recently used beyond the budget let go of.
export function useSlide(session: EngineSession, ref: SlideRef): void {
	const parts = pptxParts(session.deck)

	if (parts === undefined || session.deck.nodes.get(ref)?.kind !== "slide") return

	const residency = residencyOf(session)

	if (residency.pinned.has(ref)) return

	residency.recent.delete(ref)
	residency.recent.add(ref)

	if (residency.recent.size <= RESIDENT_SLIDES || !deckTurnsIdle(session)) return

	for (const old of residency.recent) {
		if (residency.recent.size <= RESIDENT_SLIDES) break

		// Still in a call's hands: stays recent, let go of by a later use.
		if (inUse(session, residency, old)) continue

		residency.recent.delete(old)

		if (!releasable(session, residency, old)) continue

		const notes = session.deck.nodes.get(old)?.notes

		parts.release(old)

		for (const listener of residency.listeners) listener(old, notes)
	}
}
