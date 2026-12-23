// A revocation can arrive before the page subscribes, so it is kept and replayed to each new subscriber, until the page
// stores a session: it was about the one before, and the sign-in navigates without a reload.
export function createRevokedListeners(): {
	receive(): void
	sessionStored(): void
	subscribe(callback: () => void): () => void
} {
	let revoked = false
	const listeners = new Set<() => void>()

	return {
		receive: () => {
			revoked = true

			for (const listener of listeners) {
				listener()
			}
		},
		sessionStored: () => {
			revoked = false
		},
		subscribe: callback => {
			listeners.add(callback)

			if (revoked) {
				callback()
			}

			return () => {
				listeners.delete(callback)
			}
		}
	}
}
