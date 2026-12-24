import type { CommandResult } from "@filen/office/dom/presentation"

// Text typed outside the text editor (a field of the Outline view or of the SmartArt text pane) and not sent yet: every
// save, undo and redo sends it first, and while any is pending the deck counts as unsaved. One store per open deck; its
// listeners hear when `pending` flips, never a key.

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
	readonly hold: (flush: () => Promise<CommandResult> | undefined) => TextDraft
	// Sends every field's text: whether all of it was taken (none refused), once it and what an earlier send still waits
	// for answered. Undefined when nothing was to send and nothing is waited for.
	readonly send: () => Promise<boolean> | undefined
	readonly flush: () => Promise<void>
}

export function createTextDrafts(): TextDrafts {
	const flushes = new Set<() => Promise<CommandResult> | undefined>()
	const pending = new Set<object>()
	const listeners = new Set<() => void>()
	let sending: Promise<boolean> | undefined

	const send = (): Promise<boolean> | undefined => {
		const sent = Array.from(flushes, flush => flush()).filter(answer => answer !== undefined)

		if (sent.length === 0) return sending

		const earlier = sending
		const all = Promise.all(sent).then(async answers => answers.every(answer => answer.ok) && (await earlier) !== false)
		const settled = (): void => {
			if (sending === all) sending = undefined
		}

		sending = all
		void all.then(settled, settled)

		return all
	}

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
		send,
		flush: async () => {
			await send()
		}
	}
}
