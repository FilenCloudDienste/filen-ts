// An own message's socket echo is not applied to the thread cache immediately — socketHandlers.ts parks
// the patch for the send outbox's reconcile delay. While parked the message is in NO cache, so it is
// invisible to every reader, including the ones that would otherwise undo it. This registry is how those
// paths reach it: cancel the parked patch and the echo is dropped instead of re-appearing later as a
// client-only ghost that no further event can remove.
//
// The same holds for an edit or embed-disable of a parked message: it matches nothing in any cache, so it
// is folded into the parked copy (amendOwnMessageEcho) and the patch later applies the amended message.
//
// Its own module on purpose (the delete action imports it too), and bounded by the delay itself: an
// entry lives at most one reconcile window.

import type { ChatMessage } from "@filen/sdk-rs"
import { createParkedEchoes } from "@filen/shared/parkedEchoes"

const parked = createParkedEchoes<ChatMessage>({ uuidOf: message => message.uuid, chatOf: message => message.chat })

export const {
	park: parkOwnMessageEcho,
	release: releaseOwnMessageEcho,
	cancel: cancelOwnMessageEcho,
	cancelForChat: cancelOwnMessageEchoesForChat
} = parked

// Folds a change into a parked echo. Returns whether one was parked.
export function amendOwnMessageEcho(messageUuid: string, patch: Partial<ChatMessage>): boolean {
	return parked.amend(messageUuid, message => ({ ...message, ...patch }))
}
