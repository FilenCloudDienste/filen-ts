// Text typed outside the text editor (an Outline view field) and not sent yet: every save sends it first, and while any
// is pending the deck counts as unsaved. One store per open deck; its listeners hear when `pending` flips, never a key.

export interface TextDraft {
	// The field holds text that was not sent, or whose command has not answered.
	readonly setPending: (pending: boolean) => void
	// The field is gone.
	readonly release: () => void
}

export interface TextDrafts {
	readonly pending: () => boolean
	readonly subscribe: (listener: () => void) => () => void
	// `flush` sends the field's text: its command's answer, or undefined when nothing was to send.
	readonly hold: (flush: () => Promise<unknown> | undefined) => TextDraft
	readonly flush: () => Promise<void>
}

export function createTextDrafts(): TextDrafts {
	const flushes = new Set<() => Promise<unknown> | undefined>()
	const pending = new Set<object>()
	const listeners = new Set<() => void>()

	return {
		pending: () => pending.size > 0,
		subscribe: listener => {
			listeners.add(listener)

			return () => {
				listeners.delete(listener)
			}
		},
		hold: flush => {
			const setPending = (on: boolean): void => {
				const before = pending.size > 0

				if (on) pending.add(flush)
				else pending.delete(flush)

				if (pending.size > 0 !== before) for (const listener of listeners) listener()
			}

			flushes.add(flush)

			return {
				setPending,
				release: () => {
					flushes.delete(flush)
					setPending(false)
				}
			}
		},
		flush: async () => {
			await Promise.all(Array.from(flushes, flush => flush() ?? Promise.resolve()))
		}
	}
}
