import type { DesktopFileTurn, DesktopSyncHostState, DesktopTransferResult } from "@filen/shared/desktop"
import { TRANSFER_ITEMS_MAX } from "../../shared/channels.ts"
import type { NativeSupervisor } from "../native/supervisor.ts"

// The page's uploads run on its own client, the host's downloads on the transfers client: one files-at-once limit and
// one line for both, as each page upload takes a turn among the transfers client's files (takeFileTurn) and gives it
// back when it settles. Main keeps which page holds which turn, and gives back every turn of a page that went away: the
// host would otherwise hold it until it stops.
//
// A take waits as long as the line does (no timeout): the page's release, the page going, a sign-out, a failed host or
// the take being had ends it. A take the host could not answer (it was starting and did not come up, or it exited
// while the take was in line) is sent again once a host runs, in the order the takes were first made, behind whatever
// the new host was asked for meanwhile, with the turn's latest pause state. A turn already had when its host exits is
// not taken again: that upload goes on outside the limit until it settles.
//
// A pause, resume or release is sent at once to a running host, also for a turn still in line there; one that reaches
// the host before the take it belongs to (a take that waited for the host to start) is kept there for the take. A
// release made while no host runs, or one stops, is sent once the next runs, so the place it would take is freed at
// once, and so is the latest pause state of a take sent meanwhile: a paused take is never had, so it cannot wait for the
// answer.
//
// While the host has failed (a crash loop, a missing addon, a locked keychain) no turn can be had: every take is
// answered "hostDown" and the pages are told, so they cap their own client's files at once until the host runs again.
// The uploads that went on without a turn then finish outside the host's line: until they settle, they and the host's
// transfers together can exceed the limit.

export interface FileTurns {
	take(pageId: number, id: string, paused: boolean): Promise<DesktopTransferResult<DesktopFileTurn>>
	release(pageId: number, id: string): void
	pause(pageId: number, id: string, paused: boolean): void
	// The page reloaded, crashed or closed.
	pageGone(pageId: number): void
	// The supervisor's host state, with the generation it is of.
	hostChanged(state: DesktopSyncHostState["state"], generation: number): void
	// No turn can be had: the host failed and has not run again since.
	hostDown(): boolean
	signedOut(): void
	// Turns taken or in line: the host stays up while this is above 0.
	count(): number
}

interface Turn {
	pageId: number
	paused: boolean
	// The host generation that gave it; null while in line.
	generation: number | null
	// The pause state its take was last sent with.
	sentPaused: boolean
	// Wakes a take waiting for a host to run; set only while it waits.
	wake: (() => void) | null
}

const INVALID = { ok: false, error: { code: "invalidItem" } } as const

const HELD = { ok: true, value: "held" } as const

const RELEASED = { ok: true, value: "released" } as const

const UNSUPPORTED = { ok: true, value: "unsupported" } as const

const HOST_DOWN = { ok: true, value: "hostDown" } as const

export function createFileTurns(deps: {
	supervisor: Pick<NativeSupervisor, "callTransfers" | "callTransfersIfRunning" | "ensure">
	// The host failed (true) or runs again (false).
	onHostDown(down: boolean): void
	log: { warn(message: string): void }
}): FileTurns {
	const { supervisor, log } = deps
	const turns = new Map<string, Turn>()
	// The generation of the host running now; null while none does.
	let running: number | null = null
	let down = false
	// Released while no host ran or one stopped, their takes maybe still on their way: sent once one does.
	let unsent: string[] = []

	function send(ids: readonly string[]): void {
		if (running === null) {
			unsent.push(...ids)

			return
		}

		const sentTo = running

		for (let at = 0; at < ids.length; at += TRANSFER_ITEMS_MAX) {
			const part = ids.slice(at, at + TRANSFER_ITEMS_MAX)

			void supervisor.callTransfersIfRunning("transfersReleaseTurns", { ids: part }).then(result => {
				if (result.ok || result.error.code !== "hostUnavailable") {
					return
				}

				// The host was stopping or went: their takes may wait for the next one, which may run already.
				if (running === sentTo) {
					unsent.push(...part)
				} else {
					send(part)
				}
			})
		}
	}

	function sendPause(id: string, paused: boolean): void {
		void supervisor.callTransfersIfRunning("transfersPauseTurn", { id, paused })
	}

	function drop(id: string, turn: Turn): void {
		turns.delete(id)
		turn.wake?.()
	}

	function settled(): void {
		if (turns.size === 0) {
			supervisor.ensure("file turns released")
		}
	}

	function setDown(next: boolean): void {
		if (next !== down) {
			down = next
			deps.onHostDown(next)
		}
	}

	return {
		take: async (pageId, id, paused) => {
			if (down) {
				return HOST_DOWN
			}

			if (turns.has(id)) {
				return INVALID
			}

			const turn: Turn = { pageId, paused, generation: null, sentPaused: paused, wake: null }

			turns.set(id, turn)

			for (;;) {
				const sentPaused = turn.paused
				const sentTo = running

				turn.sentPaused = sentPaused
				const result = await supervisor.callTransfers("transfersTakeTurn", { id, paused: sentPaused }, undefined, null)

				if (turns.get(id) !== turn) {
					// Released before a starting host had the take: it must not keep the turn.
					if (result.ok && result.value.turn === "held") {
						send([id])
					}

					return RELEASED
				}

				if (result.ok && result.value.turn === "held") {
					// The host that answered: a take sent while one stopped was answered by the next.
					turn.generation = running ?? sentTo

					// A change made while no host ran reached none.
					if (turn.paused !== turn.sentPaused) {
						turn.sentPaused = turn.paused
						sendPause(id, turn.paused)
					}

					return HELD
				}

				if (result.ok && result.value.turn === "unsupported") {
					turns.delete(id)
					settled()

					return UNSUPPORTED
				}

				// Anything but a host that went (or never came, or gave the turn back as it stopped) fails the take.
				if (!result.ok && result.error.code !== "hostUnavailable") {
					turns.delete(id)
					log.warn(`transfers: file turn failed: ${result.error.code}`)
					settled()

					return result
				}

				// In line again once a host runs: at once when another one already does.
				if (!down && (running === null || running === sentTo)) {
					await new Promise<void>(resolve => {
						turn.wake = resolve
					})
					turn.wake = null
				}

				if (turns.get(id) !== turn) {
					return RELEASED
				}

				if (down) {
					turns.delete(id)
					settled()

					return HOST_DOWN
				}
			}
		},
		release: (pageId, id) => {
			const turn = turns.get(id)

			if (turn?.pageId !== pageId) {
				return
			}

			drop(id, turn)
			send([id])
			settled()
		},
		pause: (pageId, id, paused) => {
			const turn = turns.get(id)

			if (turn?.pageId !== pageId || turn.paused === paused) {
				return
			}

			turn.paused = paused
			sendPause(id, paused)
		},
		pageGone: pageId => {
			const ids: string[] = []

			for (const [id, turn] of turns) {
				if (turn.pageId === pageId) {
					ids.push(id)
					drop(id, turn)
				}
			}

			if (ids.length > 0) {
				send(ids)
				settled()
			}
		},
		hostChanged: (state, generation) => {
			if (state === "running") {
				running = generation
				setDown(false)

				const ids = unsent

				unsent = []
				send(ids)

				for (const [id, turn] of turns) {
					// A take sent while the host started carries a state the page changed since; a paused one would
					// otherwise never be had, and its resume never sent.
					if (turn.generation === null && turn.wake === null && turn.paused !== turn.sentPaused) {
						turn.sentPaused = turn.paused
						sendPause(id, turn.paused)
					}

					turn.wake?.()
				}

				return
			}

			if (running === generation) {
				running = null

				for (const [id, turn] of turns) {
					if (turn.generation === generation) {
						turns.delete(id)
					}
				}
			}

			if (state === "failed") {
				setDown(true)

				for (const turn of turns.values()) {
					turn.wake?.()
				}
			}
		},
		hostDown: () => down,
		signedOut: () => {
			const all = [...turns.values()]

			turns.clear()
			unsent = []
			setDown(false)

			for (const turn of all) {
				turn.wake?.()
			}
		},
		count: () => turns.size
	}
}
