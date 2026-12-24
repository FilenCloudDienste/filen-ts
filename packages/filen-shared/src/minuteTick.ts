const MINUTE_MS = 60_000

// Epoch ms truncated to the minute.
export function minuteStamp(now: number): number {
	return now - (now % MINUTE_MS)
}

export type MinuteTick = {
	subscribe: (listener: () => void) => () => void
	// The current time truncated to the minute.
	getSnapshot: () => number
}

// The clock as an external store: one timer for every subscriber, aligned to the next wall-clock minute rather than
// started at the first subscription, so all consumers flip on the same tick. `watch` runs while there are subscribers
// and may stop the timer through `setRunning`; running again notifies at once, for the minutes that went by.
export function createMinuteTick(watch?: (setRunning: (running: boolean) => void) => () => void): MinuteTick {
	const listeners = new Set<() => void>()
	let timer: ReturnType<typeof setTimeout> | undefined
	let running = true
	let unwatch: (() => void) | undefined

	function notify(): void {
		for (const listener of listeners) {
			listener()
		}
	}

	function schedule(): void {
		if (timer !== undefined || !running || listeners.size === 0) {
			return
		}

		timer = setTimeout(
			() => {
				timer = undefined

				schedule()
				notify()
			},
			MINUTE_MS - (Date.now() % MINUTE_MS)
		)
	}

	function cancel(): void {
		if (timer !== undefined) {
			clearTimeout(timer)
			timer = undefined
		}
	}

	function setRunning(next: boolean): void {
		running = next

		if (!running) {
			cancel()

			return
		}

		schedule()
		notify()
	}

	return {
		subscribe: listener => {
			listeners.add(listener)

			if (listeners.size === 1) {
				unwatch = watch?.(setRunning)
			}

			schedule()

			return () => {
				if (!listeners.delete(listener) || listeners.size > 0) {
					return
				}

				cancel()
				unwatch?.()
				unwatch = undefined
				running = true
			}
		},
		getSnapshot: () => minuteStamp(Date.now())
	}
}
