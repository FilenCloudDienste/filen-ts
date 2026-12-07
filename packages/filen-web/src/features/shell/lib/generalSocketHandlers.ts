import type { SocketEvent, UserEventResult } from "@filen/sdk-rs"
import { registerSocketHandler } from "@/lib/sdk/socket"
import { cachedQuery, invalidateJoiningInFlight } from "@/queries/patch"
import { EVENTS_QUERY_KEY, spliceNewEvent } from "@/features/settings/queries/events"
import { reportSessionSuspect } from "@/lib/sdk/sessionHealth"
import { log } from "@/lib/log"

// The realtime GENERAL event handlers — the account-scoped socket category (password changes + the
// server's "your account log has a new entry" ping), registered on the generic socket bridge alongside
// note/chat/drive/contact. A pure consumer; the bridge itself is untouched.

type GeneralSocketEvent = Extract<SocketEvent, { type: "general" }>

// Registers the general handler on the generic bridge; returns the unregister fn. Called once by the
// authed shell's socket host. Only "general" events reach handleGeneralEvent — the registry routes by type.
export function registerGeneralSocketHandlers(): () => void {
	return registerSocketHandler("general", handleGeneralEvent)
}

export function handleGeneralEvent(event: GeneralSocketEvent): void {
	const inner = event.inner

	switch (inner.type) {
		case "passwordChanged": {
			// Sent to the old and the new key alike, so the tab that made the change hears it too: the session check
			// decides. It keeps a session the server still accepts (this tab's change, or another tab's saved key)
			// and signs out one it revoked (a change made on another device).
			reportSessionSuspect()

			break
		}

		case "newEvent": {
			// A mounted list reads the one event by its uuid (spliceNewEvent, which falls back to page one).
			// An events list nobody watches is only marked stale: its next mount reads page one once, however
			// many events arrived meanwhile. One nobody has opened has nothing to refresh.
			const query = cachedQuery<UserEventResult[]>(EVENTS_QUERY_KEY)

			if (query?.state.data === undefined) {
				break
			}

			if (query.isActive()) {
				void spliceNewEvent(inner.uuid)
			} else {
				invalidateJoiningInFlight(query)
			}

			break
		}

		default: {
			// Exhaustive over the wasm GeneralEvent union: a new SDK variant fails to compile here until mapped.
			// A newer server can still deliver one this build doesn't know, so it is logged at runtime too.
			const unhandled: never = inner

			log.error("socket", "unhandled general event", (unhandled as { type: string }).type)

			break
		}
	}
}
