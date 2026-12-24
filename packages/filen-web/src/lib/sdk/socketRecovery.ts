import { onlineManager } from "@tanstack/react-query"
import { registerSocketHandler } from "@/lib/sdk/socket"

export interface SocketRecoveryHandlers {
	// The connected socket dropped: events are missed from here on.
	dropped?: () => void
	// The authSuccess that ends a drop. `networkReturned`: the app went back online just before it, on which
	// every mounted query with refetchOnReconnect already read.
	recovered: (networkReturned: boolean) => void
}

// The socket's attempts to connect back off: after a longer wait those reads may have missed changes too.
const NETWORK_RETURN_MS = 5_000

interface Drop {
	// When the app last went back online during the drop; null while it hasn't, or is offline again.
	onlineSince: number | null
	stopWatching: () => void
}

// Tells a domain when a socket drop begins and ends. The first authSuccess of a session ends none, and a
// drop still open when the handlers are unregistered (sign-out) is forgotten.
export function registerSocketRecovery({ dropped, recovered }: SocketRecoveryHandlers): () => void {
	let drop: Drop | null = null

	const unregisterReconnecting = registerSocketHandler("reconnecting", () => {
		if (drop !== null) {
			return
		}

		const current: Drop = {
			onlineSince: null,
			stopWatching: onlineManager.subscribe(online => {
				current.onlineSince = online ? Date.now() : null
			})
		}

		drop = current
		dropped?.()
	})
	const unregisterAuthSuccess = registerSocketHandler("authSuccess", () => {
		if (drop === null) {
			return
		}

		const { onlineSince, stopWatching } = drop

		drop = null
		stopWatching()
		recovered(onlineSince !== null && Date.now() - onlineSince < NETWORK_RETURN_MS)
	})

	return () => {
		unregisterReconnecting()
		unregisterAuthSuccess()
		drop?.stopWatching()
		drop = null
	}
}
