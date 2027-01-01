import { useEffect, useState } from "react"

// Behind the moment itself, so that the clock has passed it when the timer fires.
const SLACK_MS = 50

/**
 * Whether the clock has yet to reach `moment`, turning false by itself once it does.
 *
 * The clock is state, never read while rendering: the React Compiler keeps what a render computed until one of its
 * inputs changes, and the clock is none it knows of. Between a new moment and the next tick it errs towards true.
 */
export function useIsBefore(moment: number): boolean {
	const [now, setNow] = useState<number>(() => Date.now())
	const before = now < moment

	// The clock may have been set back: a moment behind the last tick can lie ahead again (read at once), and one a tick
	// was to pass can still (`now` starts the next wait).
	useEffect(() => {
		const msLeft = moment - Date.now()

		if (!before && msLeft <= 0) {
			return
		}

		const id = setTimeout(
			() => {
				setNow(Date.now())
			},
			before ? Math.max(0, msLeft) + SLACK_MS : 0
		)

		return () => {
			clearTimeout(id)
		}
	}, [before, moment, now])

	return before
}
