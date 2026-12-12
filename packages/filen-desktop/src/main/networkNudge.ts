// Electron's `net.isOnline()` has no change event. With no window (so no page reachability) and the native host
// running, main polls it and nudges the host's socket when the network returns, instead of leaving it to its backoff.
// A wake nudges at once and once more later, since the network often comes up only after the resume. Every reading,
// the baseline included, also goes to setOnline (the host's transfers wait while offline); it drops repeats itself.

export const NET_POLL_MS = 5000
export const RESUME_REPEAT_MS = 10_000

export interface NetworkNudgeDeps {
	isOnline(): boolean
	nudge(): void
	setOnline(online: boolean): void
}

export interface NetworkNudge {
	// Polls isOnline() every NET_POLL_MS while on; on reads a baseline first (no nudge for it).
	setWatching(on: boolean): void
	// A wake: nudge now and once more after RESUME_REPEAT_MS; a later resume replaces the pending repeat.
	resumed(): void
	// Terminal: clears both timers, and later setWatching/resumed calls do nothing (will-quit can run again).
	stop(): void
}

export function createNetworkNudge(deps: NetworkNudgeDeps): NetworkNudge {
	let poll: ReturnType<typeof setInterval> | undefined
	let repeat: ReturnType<typeof setTimeout> | undefined
	let last = false
	let stopped = false

	function unwatch(): void {
		if (poll !== undefined) {
			clearInterval(poll)
			poll = undefined
		}
	}

	return {
		setWatching: on => {
			if (!on || stopped) {
				unwatch()

				return
			}

			if (poll !== undefined) {
				return
			}

			last = deps.isOnline()
			deps.setOnline(last)
			poll = setInterval(() => {
				const online = deps.isOnline()

				if (online !== last) {
					deps.setOnline(online)
				}

				if (online && !last) {
					deps.nudge()
				}

				last = online
			}, NET_POLL_MS)
		},
		resumed: () => {
			if (stopped) {
				return
			}

			clearTimeout(repeat)
			deps.nudge()
			repeat = setTimeout(() => {
				repeat = undefined
				deps.nudge()
			}, RESUME_REPEAT_MS)
		},
		stop: () => {
			stopped = true
			unwatch()
			clearTimeout(repeat)
			repeat = undefined
		}
	}
}

// Main's one network state (the page's online and offline events, or net.isOnline() with no window), starting online:
// every change, and only a change, goes to `changed`, which tells both the native host and the Cloud Files helper.
export interface NetworkState {
	online(): boolean
	set(online: boolean): void
}

export function createNetworkState(changed: (online: boolean) => void): NetworkState {
	let current = true

	return {
		online: () => current,
		set: online => {
			if (online === current) {
				return
			}

			current = online
			changed(online)
		}
	}
}
