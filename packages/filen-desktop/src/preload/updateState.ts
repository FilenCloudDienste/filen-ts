import type { DesktopUpdateState } from "@filen/shared/desktop"

// Main sends the update state when the page loads and on every change, possibly before the page subscribes: the last
// one is kept and replayed to each new subscriber.
export function createUpdateStateListeners(): {
	receive(state: DesktopUpdateState): void
	subscribe(callback: (state: DesktopUpdateState) => void): () => void
} {
	let last: DesktopUpdateState | null = null
	// Keyed by a token per subscribe, so one callback subscribed twice is two listeners.
	const listeners = new Map<object, (state: DesktopUpdateState) => void>()

	return {
		receive: state => {
			last = state

			for (const listener of listeners.values()) {
				listener(state)
			}
		},
		subscribe: callback => {
			const token = {}

			listeners.set(token, callback)

			if (last !== null) {
				callback(last)
			}

			return () => {
				listeners.delete(token)
			}
		}
	}
}

// A reminder is shown once: one main sends before the page subscribed waits for the first subscriber only (a later
// one replaces it), and the rest go live to every subscriber.
export function createReminderListeners(): {
	receive(version: string): void
	subscribe(callback: (version: string) => void): () => void
} {
	let unsent: string | null = null
	const listeners = new Map<object, (version: string) => void>()

	return {
		receive: version => {
			if (listeners.size === 0) {
				unsent = version

				return
			}

			for (const listener of listeners.values()) {
				listener(version)
			}
		},
		subscribe: callback => {
			const token = {}

			listeners.set(token, callback)

			const pending = unsent

			unsent = null

			if (pending !== null) {
				callback(pending)
			}

			return () => {
				listeners.delete(token)
			}
		}
	}
}
