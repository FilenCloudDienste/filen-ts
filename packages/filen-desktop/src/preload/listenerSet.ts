// A page's listeners on one of main's event streams: `subscribe(true)` with the first listener, `subscribe(false)` after
// the last. `rejoin` runs when a listener joins a set already subscribed, for a stream that starts with a snapshot to
// ask main for a fresh one (the earlier listeners see it too; a snapshot replaces what they hold).
export function createListenerSet<T>(
	subscribe: (on: boolean) => void,
	rejoin?: () => void
): { add(callback: (event: T) => void): () => void; emit(event: T): void } {
	// Keyed by a token per add, so one callback added twice is two listeners.
	const listeners = new Map<object, (event: T) => void>()

	return {
		add: callback => {
			const token = {}

			listeners.set(token, callback)

			if (listeners.size === 1) {
				subscribe(true)
			} else {
				rejoin?.()
			}

			return () => {
				if (listeners.delete(token) && listeners.size === 0) {
					subscribe(false)
				}
			}
		},
		emit: event => {
			for (const listener of listeners.values()) {
				listener(event)
			}
		}
	}
}
