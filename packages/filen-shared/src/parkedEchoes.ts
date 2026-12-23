// Socket echoes of the account's own chat messages that a client holds back while its own send reconciles
// the optimistic copy. A parked message is in no cache, so nothing that reads a cache can undo or change it;
// this registry is how a delete, an edit or an embed change reaches it. An entry lives as long as its timer.

export interface ParkedEchoes<M> {
	park: (message: M, timeoutId: ReturnType<typeof setTimeout>) => void
	// For the parked patch's own timer: drops the bookkeeping, never the timer. Returns the message as amended
	// while parked, or undefined when it is not parked.
	release: (messageUuid: string) => M | undefined
	// Folds a change into a parked message. Returns whether one was parked.
	amend: (messageUuid: string, updater: (message: M) => M) => boolean
	// Returns whether a message was parked, so a caller can tell an unknown uuid from one it just dropped.
	cancel: (messageUuid: string) => boolean
	cancelForChat: (chatUuid: string) => void
}

export function createParkedEchoes<M>({
	uuidOf,
	chatOf
}: {
	uuidOf: (message: M) => string
	chatOf: (message: M) => string
}): ParkedEchoes<M> {
	const parked = new Map<string, { message: M; timeoutId: ReturnType<typeof setTimeout> }>()

	const cancel = (messageUuid: string): boolean => {
		const echo = parked.get(messageUuid)

		if (echo === undefined) {
			return false
		}

		clearTimeout(echo.timeoutId)
		parked.delete(messageUuid)

		return true
	}

	return {
		park: (message, timeoutId) => {
			parked.set(uuidOf(message), { message, timeoutId })
		},
		release: messageUuid => {
			const echo = parked.get(messageUuid)

			parked.delete(messageUuid)

			return echo?.message
		},
		amend: (messageUuid, updater) => {
			const echo = parked.get(messageUuid)

			if (echo === undefined) {
				return false
			}

			echo.message = updater(echo.message)

			return true
		},
		cancel,
		cancelForChat: chatUuid => {
			for (const [messageUuid, echo] of parked) {
				if (chatOf(echo.message) === chatUuid) {
					cancel(messageUuid)
				}
			}
		}
	}
}
