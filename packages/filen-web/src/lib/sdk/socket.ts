import * as Comlink from "comlink"
import type { SocketEvent, MaybeEncrypted } from "@filen/sdk-rs"
import type { SocketReconnectReason } from "@filen/shared/reachability"
import { sdkApi } from "@/lib/sdk/client"
import { log } from "@/lib/log"
import { currentSocketEpoch, socketAuthenticated, socketDropped } from "@/lib/sdk/socketSession"
import { reportSessionSuspect } from "@/lib/sdk/sessionHealth"
import { SocketTimeline, type SocketTransition } from "@/lib/sdk/socketTimeline"

// The main-thread half of the realtime socket bridge, generic over event categories; each feature's handlers live in
// that feature, never here. One subscription for the whole app (started by the authed shell, torn down on logout).
// Domain modules register a handler per top-level event.type; unknown/unregistered types are ignored silently.

// A handler receives the narrowed event for the exact `type` it registered under.
export type SocketHandlerFor<T extends SocketEvent["type"]> = (event: Extract<SocketEvent, { type: T }>) => void

// Internally every handler is stored under this widened shape (dispatch only ever calls one with the
// event whose `type` it was registered under, so the narrowing the caller declared always holds).
type StoredHandler = (event: SocketEvent) => void

// Keyed by top-level event.type ("note" | "drive" | "chat" | "contact" | "general" | "authSuccess" …).
// A Set so a domain can register more than one handler and the same handler can't double-register.
const registry: Map<string, Set<StoredHandler>> = new Map<string, Set<StoredHandler>>()

// Register a handler for one event category; returns an unregister fn. The Extract-typed signature
// means a "note" handler is handed `{ type: "note" } & NoteSocketEvent` with no cast at the call site.
export function registerSocketHandler<T extends SocketEvent["type"]>(type: T, handler: SocketHandlerFor<T>): () => void {
	const stored = handler as StoredHandler

	let handlers = registry.get(type)

	if (handlers === undefined) {
		handlers = new Set<StoredHandler>()

		registry.set(type, handlers)
	}

	handlers.add(stored)

	return () => {
		const set = registry.get(type)

		if (set === undefined) {
			return
		}

		set.delete(stored)

		if (set.size === 0) {
			registry.delete(type)
		}
	}
}

// Up and down times for the transition log lines; reset on stop() so a new sign-in starts with a first connect.
const timeline = new SocketTimeline()

// One line per transition, with the tab's visibility so drops can be matched against tab switches.
function logTransition(type: SocketTransition): void {
	log.info("socket", type, { ...timeline.transition(type, performance.now()), visibility: document.visibilityState })
}

// The single entry point the worker's proxied callback invokes for every event. Fans out to the
// handlers registered for that category; a throwing handler is logged and never aborts the fan-out or
// the socket. A category with no handler registered is a silent no-op.
function dispatch(event: SocketEvent): void {
	// Before the fan-out, so a read a handler starts (a reconnect re-read) already counts as live.
	if (event.type === "authSuccess") {
		socketAuthenticated()
		logTransition(event.type)
	} else if (event.type === "reconnecting" || event.type === "authFailed" || event.type === "unsubscribed") {
		socketDropped()
		logTransition(event.type)
	}

	// The server refused the socket's API key: the same check as a refused call.
	if (event.type === "authFailed") {
		reportSessionSuspect()
	}

	const handlers = registry.get(event.type)

	if (handlers === undefined) {
		return
	}

	for (const handler of handlers) {
		try {
			handler(event)
		} catch (e) {
			log.error("socket", "handler threw", event.type, e)
		}
	}
}

// Decrypted-only guard for a MaybeEncrypted payload field (content/title on note events, name/mime on
// drive events, …). A payload can legitimately arrive still-encrypted (a key the session can't yet
// resolve); the Encrypted arm is logged and skipped — returning undefined — never thrown. Generic so
// every domain's handlers share this one guard.
export function decryptedOrSkip<T>(value: MaybeEncrypted<T>, context: string): T | undefined {
	if ("Decrypted" in value) {
		return value.Decrypted
	}

	log.warn("socket", "received encrypted payload, skipping", context)

	return undefined
}

// The network may be back: a socket waiting out its reconnect backoff tries now instead (the SDK backs
// failed connects off up to a minute). Nothing to cut short while the socket is authenticated, and nothing
// is asked before start() (signed out) or after stop() (logout).
export function wakeSocket(reason: SocketReconnectReason): void {
	const asked = currentSocketEpoch() === null && socketBridge.isStarted()

	log.debug("socket", "wake", { reason, asked, visibility: document.visibilityState })

	if (!asked) {
		return
	}

	sdkApi.reconnectSocket().catch((e: unknown) => {
		log.warn("socket", "reconnectSocket failed", e)
	})
}

class SocketBridge {
	private started = false
	// Between start() and stop(), a failed subscription included: the shell wants the socket.
	private wanted = false
	// The Comlink.proxy handed to the worker, one per subscription: only the held one's events and outcome count. Held
	// so it is not GC'd while the worker's ListenerHandle still references it; a plain wrapping fn, same idiom as the
	// upload/download onProgress proxies.
	private proxied: StoredHandler | null = null
	private readonly startedListeners = new Set<() => void>()

	// Idempotent — a second start() while already subscribed is a no-op (the shell mounts once, but a
	// StrictMode double-effect must not double-subscribe). `started` flips BEFORE the await so a
	// synchronous second call can't slip a second subscribe through the round trip.
	public async start(): Promise<void> {
		if (this.started) {
			return
		}

		this.wanted = true

		await this.subscribe()
	}

	// The worker's live client was replaced, which freed the subscription with the old one: subscribes on the new
	// client. The handlers hear of a drop first, so the authSuccess that follows reads what the gap missed.
	public async restart(): Promise<void> {
		if (!this.wanted) {
			return
		}

		dispatch({ type: "reconnecting" })

		await this.subscribe()
	}

	private async subscribe(): Promise<void> {
		const proxied = Comlink.proxy((event: SocketEvent) => {
			if (this.proxied === proxied) {
				dispatch(event)
			}
		})

		this.proxied = proxied
		this.setStarted(true)

		try {
			await sdkApi.subscribeToSocket(proxied)
		} catch (e) {
			// Replaced or stopped meanwhile.
			if (this.proxied !== proxied) {
				return
			}

			// Roll back so a later start() can retry; the worker frees any half-made handle on the next
			// subscribe/logout.
			this.proxied = null
			this.setStarted(false)

			log.error("socket", "subscribeToSocket failed", e)
		}
	}

	// Wired into logout BEFORE the local wipe (mirrors notesSync.cancel). Releases the worker's handle,
	// then drops the held proxy so it can be collected — the worker has freed its ListenerHandle and will
	// not invoke the callback again. Safe to call when never started.
	public async stop(): Promise<void> {
		this.wanted = false

		if (!this.started) {
			return
		}

		this.proxied = null
		this.setStarted(false)
		socketDropped()
		timeline.reset()

		try {
			await sdkApi.unsubscribeFromSocket()
		} catch (e) {
			log.error("socket", "unsubscribeFromSocket failed", e)
		}
	}

	// The authed shell's subscription is running (or being made): the user is signed in.
	public isStarted(): boolean {
		return this.started
	}

	// Called after every isStarted() change.
	public onStartedChange(listener: () => void): () => void {
		this.startedListeners.add(listener)

		return () => {
			this.startedListeners.delete(listener)
		}
	}

	private setStarted(started: boolean): void {
		if (this.started === started) {
			return
		}

		this.started = started

		for (const listener of this.startedListeners) {
			listener()
		}
	}
}

export const socketBridge = new SocketBridge()
