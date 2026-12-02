// How long the realtime socket stays up and down, for one log line per transition. Pure: the caller passes a
// monotonic clock reading (performance.now()) and logs what comes back; no timer is ever set.

export type SocketTransition = "reconnecting" | "authSuccess" | "authFailed" | "unsubscribed"

export type SocketTransitionTiming =
	// authSuccess: how long the socket was down, its first connect since sign-in, or a re-auth of a live session
	// (which keeps that session's start).
	| { downFor: string }
	| { firstConnect: true }
	| { reauthenticated: true; liveFor: string }
	// A drop: how long the session that ended had been authenticated, or how long the socket has been down
	// already when it drops again before authenticating.
	| { liveFor: string }
	| { downFor: string; stillDown: true }
	| Record<string, never>

export function formatElapsed(ms: number): string {
	const clamped = Math.max(0, ms)

	if (clamped < 1000) {
		return `${String(Math.round(clamped))}ms`
	}

	if (clamped < 60_000) {
		return `${(clamped / 1000).toFixed(1)}s`
	}

	const totalSeconds = Math.floor(clamped / 1000)

	if (totalSeconds < 3600) {
		return `${String(Math.floor(totalSeconds / 60))}m ${String(totalSeconds % 60).padStart(2, "0")}s`
	}

	const totalMinutes = Math.floor(totalSeconds / 60)

	return `${String(Math.floor(totalMinutes / 60))}h ${String(totalMinutes % 60).padStart(2, "0")}m`
}

export class SocketTimeline {
	private liveSince: number | null = null
	// The first drop since the last authSuccess; a later drop in the same outage keeps it.
	private downSince: number | null = null

	public transition(type: SocketTransition, now: number): SocketTransitionTiming {
		if (type === "authSuccess") {
			if (this.liveSince !== null) {
				return { reauthenticated: true, liveFor: formatElapsed(now - this.liveSince) }
			}

			const downSince = this.downSince

			this.liveSince = now
			this.downSince = null

			return downSince === null ? { firstConnect: true } : { downFor: formatElapsed(now - downSince) }
		}

		const liveSince = this.liveSince

		this.liveSince = null

		if (liveSince !== null) {
			this.downSince = now

			return { liveFor: formatElapsed(now - liveSince) }
		}

		if (this.downSince !== null) {
			return { downFor: formatElapsed(now - this.downSince), stillDown: true }
		}

		// Dropped before it ever authenticated: the outage starts here.
		this.downSince = now

		return {}
	}

	// Signed out: the next sign-in's first authSuccess is a first connect again.
	public reset(): void {
		this.liveSince = null
		this.downSince = null
	}
}
