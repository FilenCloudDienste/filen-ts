// A page's listeners on one of main's event streams: `subscribe(true)` with the first listener, `subscribe(false)` after
// the last. For a stream that starts with a snapshot, `snapshot.request` runs when a listener joins a set already
// subscribed, to ask main for a fresh one (the earlier listeners see it too; a snapshot replaces what they hold), and
// every listener sees nothing before its first snapshot (`snapshot.is`): a change sent before it would apply to a state
// the listener never had.
export function createListenerSet<T>(
	subscribe: (on: boolean) => void,
	snapshot?: { request(): void; is(event: T): boolean }
): { add(callback: (event: T) => void): () => void; emit(event: T): void } {
	// Keyed by a token per add, so one callback added twice is two listeners.
	const listeners = new Map<object, { callback: (event: T) => void; started: boolean }>()

	return {
		add: callback => {
			const token = {}

			listeners.set(token, { callback, started: snapshot === undefined })

			if (listeners.size === 1) {
				subscribe(true)
			} else {
				snapshot?.request()
			}

			return () => {
				if (listeners.delete(token) && listeners.size === 0) {
					subscribe(false)
				}
			}
		},
		emit: event => {
			const starts = snapshot?.is(event) === true

			for (const listener of listeners.values()) {
				if (starts) {
					listener.started = true
				}

				if (listener.started) {
					listener.callback(event)
				}
			}
		}
	}
}
