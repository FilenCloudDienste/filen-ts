// A counter of the SDK worker's session changes, for whatever holds a copy of the session elsewhere (the thumbnail
// SDK, lib/sdk/thumbnailSdk.ts, and the service worker's client, features/drive/lib/saveDownload.ts): a copy taken at
// one epoch is stale at any other. Kept free of imports, like sessionHealth.ts: lib/sdk/client.ts wraps every call
// with it.

// The SDK worker calls that replace, re-key or drop its client.
const SESSION_CALLS: ReadonlySet<string> = new Set(["login", "completePasswordReset", "injectClient", "changePassword", "logout"])

let epoch = 0
const listeners = new Set<() => void>()

export function sessionEpoch(): number {
	return epoch
}

// Returns the unsubscribe.
export function onSessionEpoch(listener: () => void): () => void {
	listeners.add(listener)

	return () => {
		listeners.delete(listener)
	}
}

function bump(): void {
	epoch++

	for (const listener of [...listeners]) {
		listener()
	}
}

// Wraps the worker remote so a session call bumps the epoch when it is made and again when it settles: a copy taken
// while it ran is as stale as one taken before it.
export function trackSessionEpoch<T extends object>(remote: T): T {
	return new Proxy(remote, {
		get(target, property, receiver) {
			const value: unknown = Reflect.get(target, property, receiver)

			// Comlink resolves `then` itself, and symbols are its own control keys.
			if (typeof property !== "string" || !SESSION_CALLS.has(property) || typeof value !== "function") {
				return value
			}

			return (...args: unknown[]) => {
				bump()

				const result: unknown = Reflect.apply(value, target, args)

				if (result instanceof Promise) {
					return result.finally(bump)
				}

				bump()

				return result
			}
		}
	})
}
