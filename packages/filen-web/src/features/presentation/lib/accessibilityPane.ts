import { useSyncExternalStore } from "react"
import type { AccessibilityReport } from "@filen/office/core/presentation"
import type { PresentationSessionApi } from "@filen/office/dom/presentation"

// The Accessibility pane's state for one editor session: whether it is open, and the deck's check as the worker last
// answered it. Checked when the pane opens and again for each new history revision while it is open (a burst of edits
// asks once, after the last), never while it is closed.

export interface AccessibilityPaneState {
	readonly open: boolean
	// The last answer; undefined while the first is on its way.
	readonly report: AccessibilityReport | undefined
	readonly failed: boolean
	// Bumps when the pane should take focus.
	readonly focus: number
}

export interface AccessibilityPaneStore {
	readonly subscribe: (listener: () => void) => () => void
	readonly getSnapshot: () => AccessibilityPaneState
	readonly setOpen: (open: boolean, focus?: boolean) => void
	readonly toggle: (focus?: boolean) => void
	// The check of the deck at `revision` (a repeat of the last ask does nothing); `abort` stops a call in the worker.
	readonly request: (session: AccessibilitySession, revision: number, abort: (call: Promise<unknown>) => void) => void
}

type AccessibilitySession = Pick<PresentationSessionApi, "accessibility">

// Edits in a burst are checked once, this long after the last.
export const ACCESSIBILITY_RECHECK_MS = 400

export function createAccessibilityPane(): AccessibilityPaneStore {
	let state: AccessibilityPaneState = { open: false, report: undefined, failed: false, focus: 0 }
	let token = 0
	let asked: { readonly session: object; readonly revision: number } | undefined
	let timer: ReturnType<typeof setTimeout> | undefined
	// The check on its way, stopped in the worker once its answer is no longer wanted.
	let pending: { readonly abort: (call: Promise<unknown>) => void; readonly promise: Promise<AccessibilityReport> } | undefined
	const listeners = new Set<() => void>()
	const set = (next: Partial<AccessibilityPaneState>): void => {
		state = { ...state, ...next }

		for (const listener of listeners) listener()
	}
	const cancel = (): void => {
		if (timer !== undefined) clearTimeout(timer)

		timer = undefined
	}
	const abort = (): void => {
		if (pending === undefined) return

		pending.abort(pending.promise)
		pending = undefined
	}
	const setOpen = (open: boolean, focus = false): void => {
		if (state.open === open && !focus) return

		// Closed, it forgets the report (checked again when it opens).
		if (!open) {
			cancel()
			abort()
			asked = undefined
			token++
		}

		set({ open, ...(open ? {} : { report: undefined, failed: false }), ...(open && focus ? { focus: state.focus + 1 } : {}) })
	}
	const ask = (session: AccessibilitySession, stop: (call: Promise<unknown>) => void): void => {
		abort()

		const mine = ++token
		const promise = session.accessibility()

		pending = { abort: stop, promise }

		void promise.then(
			report => {
				if (mine !== token) return

				pending = undefined
				set({ report, failed: false })
			},
			() => {
				if (mine !== token) return

				pending = undefined
				set({ failed: true })
			}
		)
	}

	return {
		subscribe: listener => {
			listeners.add(listener)

			return () => {
				listeners.delete(listener)
			}
		},
		getSnapshot: () => state,
		setOpen,
		toggle: focus => {
			setOpen(!state.open, focus)
		},
		request: (session, revision, stop) => {
			if (!state.open) return
			if (asked?.session === session && asked.revision === revision) return

			const first = asked?.session !== session

			asked = { session, revision }
			cancel()

			// The first check of a deck runs at once; a later one waits for the edits to settle.
			if (first) {
				if (state.report !== undefined) set({ report: undefined, failed: false })

				ask(session, stop)

				return
			}

			timer = setTimeout(() => {
				timer = undefined
				ask(session, stop)
			}, ACCESSIBILITY_RECHECK_MS)
		}
	}
}

const CLOSED: AccessibilityPaneState = { open: false, report: undefined, failed: false, focus: 0 }
const NO_STORE = {
	subscribe: () => () => undefined,
	getSnapshot: () => CLOSED
}

export function useAccessibilityPane(store: AccessibilityPaneStore | undefined): AccessibilityPaneState {
	const source = store ?? NO_STORE

	return useSyncExternalStore(source.subscribe, source.getSnapshot)
}
