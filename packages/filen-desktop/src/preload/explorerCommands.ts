import type { DesktopExplorerCommand } from "@filen/shared/desktop"

export interface ExplorerCommandRelay {
	push(command: DesktopExplorerCommand): void
	subscribe(callback: (command: DesktopExplorerCommand) => void): () => void
}

// How long a command waits for a subscriber: a page loading takes less, and a sign-in later is not what the click asked
// for (it may be another account's).
export const EXPLORER_COMMAND_HOLD_MS = 30_000

// File Explorer's commands as main sends them: to every subscriber, or, while none listens (the page loads, or is
// signed out), the latest held for the first one to subscribe within EXPLORER_COMMAND_HOLD_MS. An older one is dropped:
// the user asked for the last.
export function createExplorerCommandRelay(now: () => number = Date.now): ExplorerCommandRelay {
	const listeners = new Set<(command: DesktopExplorerCommand) => void>()
	let pending: { command: DesktopExplorerCommand; at: number } | null = null

	return {
		push: command => {
			if (listeners.size === 0) {
				pending = { command, at: now() }

				return
			}

			for (const listener of listeners) {
				listener(command)
			}
		},
		subscribe: callback => {
			listeners.add(callback)

			const held = pending

			pending = null

			if (held !== null && now() - held.at <= EXPLORER_COMMAND_HOLD_MS) {
				callback(held.command)
			}

			return () => {
				listeners.delete(callback)
			}
		}
	}
}
