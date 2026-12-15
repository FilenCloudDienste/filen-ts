import type { ManagedFuture } from "@filen/sdk-rs"

// In the desktop app the page's uploads share one files-at-once limit and one line with the host's own transfers: each
// takes a turn from the host's transfers client before its SDK call and gives it back when it settles. The main thread
// hands this worker the broker at startup (window.desktop is the main thread's only); in a browser there is none, and
// nothing here runs.

// The broker as the main thread serves it (features/desktop/lib/fileTurns.ts). `take` resolves true once the turn is
// had (or released meanwhile), false when the host's SDK has no turns or the host has failed (the upload then goes on
// without; the page's own client then holds the files at once), and rejects
// when the host refused it, which fails the upload. `control` is the transfer it is for, which the page watches while
// it waits (an export's stall watchdog).
export interface FileTurnBroker {
	take(id: string, paused: boolean, control: string): Promise<boolean>
	release(id: string): Promise<void>
	pause(id: string, paused: boolean): Promise<void>
}

let broker: FileTurnBroker | null = null

// Turn ids by the transfer control (a transfer id, or a directory run's id) whose pause they follow.
const byControl = new Map<string, Set<string>>()

const ignore = (): void => undefined

export function setFileTurnBroker(next: FileTurnBroker): void {
	broker = next
}

// Waits for the upload's turn and returns what gives it back (idempotent), for the upload's finally; null without a
// broker, at no cost. Taken paused when `future`'s pause holds; an abort while in line gives it back and returns at
// once, so the upload's own call then ends as cancelled. Rejects when the host refused the turn.
export function takeFileTurn(control: string, future: ManagedFuture): Promise<() => void> | null {
	const turns = broker

	if (turns === null) {
		return null
	}

	const signal = future.abortSignal

	if (signal?.aborted === true) {
		return Promise.resolve(ignore)
	}

	const id = crypto.randomUUID()
	let ids = byControl.get(control)

	if (ids === undefined) {
		ids = new Set()
		byControl.set(control, ids)
	}

	const own = ids
	let given = false

	own.add(id)

	const forget = (): void => {
		own.delete(id)

		if (own.size === 0 && byControl.get(control) === own) {
			byControl.delete(control)
		}
	}
	const release = (): void => {
		if (!given) {
			given = true
			forget()
			turns.release(id).catch(ignore)
		}
	}

	return new Promise((resolve, reject) => {
		const aborted = (): void => {
			release()
			resolve(ignore)
		}

		signal?.addEventListener("abort", aborted, { once: true })
		turns.take(id, future.pauseSignal?.isPaused() === true, control).then(
			() => {
				signal?.removeEventListener("abort", aborted)
				// Given back also when none was had: the broker counts the uploads that went on without one.
				resolve(release)
			},
			(error: unknown) => {
				signal?.removeEventListener("abort", aborted)
				given = true
				forget()
				reject(error instanceof Error ? error : new Error(String(error)))
			}
		)
	})
}

// A pause or resume of `control` reaches the host's turns it holds or waits for: a paused upload frees its place, a
// resumed one goes on at once.
export function forwardTurnPause(control: string, paused: boolean): void {
	const turns = broker

	if (turns === null) {
		return
	}

	for (const id of byControl.get(control) ?? []) {
		turns.pause(id, paused).catch(ignore)
	}
}
