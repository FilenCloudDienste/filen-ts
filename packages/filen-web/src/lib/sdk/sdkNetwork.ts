// Whether the page has a network interface, as the page's SDK instances hear it (the SDK worker and the thumbnail
// worker). The service worker is told only that it changed and reads navigator.onLine itself (SW_MSG_NETWORK): Chromium
// fires no online or offline event in a worker. Fed by lib/reachability.ts from the interface state only,
// never Filen's reachability probe: the SDK holds a failed transfer's retries while it is offline.

let online = true
const listeners = new Set<(online: boolean) => void>()

export function sdkNetworkIsOnline(): boolean {
	return online
}

// Calls the listeners on a change only.
export function setSdkNetworkOnline(next: boolean): void {
	if (next === online) {
		return
	}

	online = next

	for (const listener of listeners) {
		listener(next)
	}
}

export function onSdkNetworkChange(listener: (online: boolean) => void): () => void {
	listeners.add(listener)

	return () => {
		listeners.delete(listener)
	}
}
