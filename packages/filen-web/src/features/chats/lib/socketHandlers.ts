import type { Chat, ChatMessage, ChatParticipant, MaybeEncrypted, ChatTypingType } from "@filen/sdk-rs"
import { notifyManager } from "@tanstack/react-query"
import { registerSocketHandler, decryptedOrSkip } from "@/lib/sdk/socket"
import { accountQueryGet } from "@/queries/account"
import { log } from "@/lib/log"
import { withoutKey } from "@/lib/utils"
import { sdkApi } from "@/lib/sdk/client"
import { queryClient } from "@/queries/client"
import { removeQueriesAndPersisted } from "@/queries/persist"
import {
	chatsQueryUpdate,
	chatsQueryUpsert,
	chatsQueryGet,
	chatsQueryRemove,
	chatsQueryAdvanceFocus,
	chatsQueryPatchLastMessage,
	markChatsListUnsynced
} from "@/features/chats/queries/chats"
import {
	chatMessagesQueryAppend,
	chatMessagesQueryGet,
	chatMessagesQueryKey,
	chatMessagesQueryPatch,
	markChatMessagesUnsynced
} from "@/features/chats/queries/chatMessages"
import { refetchChatsAndMessages } from "@/features/chats/lib/refetchChatsAndMessages"
import { compareMessagesForDisplay } from "@/features/chats/lib/sort"
import { newestMessage } from "@filen/shared"
import { useSocketStatusStore } from "@/features/chats/store/useSocketStatus"
import { purgeChatInflightState } from "@/features/chats/lib/inflight"
import { applyTypingSignal, clearTypingForSender } from "@/features/chats/lib/typing"
import { useChatTypingStore, type ChatTypingUser } from "@/features/chats/store/useChatTyping"
import { isChatFocused, getFocusedChat, setFocusedChat } from "@/features/chats/lib/focusedChat"
import { chatLastFocus } from "@/features/chats/lib/unread.logic"
import {
	parkOwnMessageEcho,
	releaseOwnMessageEcho,
	amendOwnMessageEcho,
	cancelOwnMessageEcho,
	cancelOwnMessageEchoesForChat
} from "@/features/chats/lib/parkedOwnMessages"
import { followDeletedMessage } from "@/features/chats/lib/deletedLastMessage"
import { sync } from "@/features/chats/lib/sync"

// The realtime CHAT event handlers — a faithful port of filen-mobile's chats socketHandlers.ts semantics
// onto the flat wasm surface, registered on the generic socket bridge (a pure consumer; the bridge itself
// is untouched). One handler per top-level type: "chat" for the domain events, plus "reconnecting" /
// "authSuccess" for the reconnect full-reconcile (see the section below).

type UuidStr = Chat["uuid"]

// The wasm `ChatEvent` union resolves to `any` for consumers here: sdk-rs.d.ts ships a DUPLICATE
// `ChatTyping` interface declaration whose members conflict (senderId number vs bigint, chat vs
// conversation), which poisons `ChatEvent` (and thus the "chat" arm of SocketEvent) to `any` under this
// build's skipLibCheck. Re-declare the exact variant shapes we consume — verified field-by-field against
// the browser export condition of sdk-rs.d.ts@0.4.34 — so every handler narrows type-safely off a real
// discriminated union instead of reading properties off `any`.
type ChatEventInner =
	| { type: "messageNew"; msg: ChatMessage }
	| { type: "messageEdited"; chat: UuidStr; uuid: UuidStr; newContent: MaybeEncrypted<string>; editedTimestamp: bigint }
	| { type: "messageDelete"; uuid: UuidStr }
	| { type: "messageEmbedDisabled"; uuid: UuidStr }
	| {
			type: "typing"
			chat: UuidStr
			senderId: number
			senderEmail: string
			senderNickName: string
			senderAvatar?: string
			timestamp: bigint
			typingType: ChatTypingType
	  }
	| { type: "conversationsNew"; chat: Chat }
	| { type: "conversationDeleted"; uuid: UuidStr }
	| { type: "conversationNameEdited"; chat: UuidStr; newName: MaybeEncrypted<string> }
	| { type: "conversationParticipantNew"; chat: UuidStr; participant: ChatParticipant }
	| { type: "conversationParticipantLeft"; uuid: UuidStr; userId: bigint }

export interface TypedChatSocketEvent {
	inner: ChatEventInner
	chatMessageId: bigint
}

// Own messages: hold the socket-echo cache patch this long so the send outbox's commit reconciles the
// optimistic copy (uuid === inflightId) into its server uuid FIRST — otherwise an echo landing before the
// commit would double-render (optimistic bubble + server bubble) until the commit prunes the optimistic
// one. Mobile's exact value; foreign messages patch effectively immediately. A follower tab of the outbox
// never paints an optimistic copy into its cache (its pending bubble is a mirror of the leader's queue),
// so it has nothing to reconcile: parking there would only hide the message between the leader's drain
// broadcast and the park's expiry.
const OWN_MESSAGE_RECONCILE_DELAY_MS = 3_000
const FOREIGN_MESSAGE_DELAY_MS = 1

// A foreign message read in the open chat advances lastFocus in the cache at once; the server learns it
// once per burst, this long after the burst's last message (or sooner: the thread closing or the tab
// hiding flushes it). Without the write, the next list read brings the server's older lastFocus back and
// turns messages already read unread again, here and on every other device.
export const CHAT_FOCUS_PERSIST_DELAY_MS = 2_500

const pendingFocusPersists = new Map<string, ReturnType<typeof setTimeout>>()

function scheduleChatFocusPersist(chatUuid: string): void {
	clearTimeout(pendingFocusPersists.get(chatUuid))
	pendingFocusPersists.set(
		chatUuid,
		setTimeout(() => {
			persistChatFocus(chatUuid)
		}, CHAT_FOCUS_PERSIST_DELAY_MS)
	)
}

function persistChatFocus(chatUuid: string): void {
	pendingFocusPersists.delete(chatUuid)

	const chat = chatsQueryGet()?.find(c => c.uuid === chatUuid)

	if (chat === undefined) {
		return
	}

	sdkApi
		.updateLastChatFocusTimesNow([chat])
		.then(([refreshed]) => {
			if (refreshed !== undefined) {
				chatsQueryAdvanceFocus(refreshed)
			}
		})
		.catch((e: unknown) => {
			log.warn("socket", "persisting the open chat's read position failed", e)
		})
}

// Sends a pending read-position write now: the thread closing (one chat) or the tab hiding (all).
export function flushChatFocusPersist(chatUuid?: string): void {
	for (const [uuid, timeoutId] of [...pendingFocusPersists]) {
		if (chatUuid === undefined || uuid === chatUuid) {
			clearTimeout(timeoutId)
			persistChatFocus(uuid)
		}
	}
}

function cancelChatFocusPersist(chatUuid?: string): void {
	for (const [uuid, timeoutId] of [...pendingFocusPersists]) {
		if (chatUuid === undefined || uuid === chatUuid) {
			clearTimeout(timeoutId)
			pendingFocusPersists.delete(uuid)
		}
	}
}

if (typeof document !== "undefined") {
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "hidden") {
			flushChatFocusPersist()
		}
	})
}

// Resolve the chat that currently holds `messageUuid` in its message cache — MessageDelete /
// MessageEmbedDisabled carry only the message uuid (no chat), so mobile searches every cached thread.
function findChatUuidForMessage(messageUuid: string): string | undefined {
	return chatsQueryGet()?.find(chat => chatMessagesQueryGet(chat.uuid)?.some(m => m.uuid === messageUuid))?.uuid
}

export function handleChatEvent(event: TypedChatSocketEvent): void {
	const inner = event.inner

	switch (inner.type) {
		case "typing": {
			const user: ChatTypingUser = {
				// BigInt-coerced at the seam: senderId is `number` on the wasm surface (a codegen quirk —
				// every other user id is bigint), so it must be coerced before it can match a bigint account id.
				senderId: BigInt(inner.senderId),
				senderEmail: inner.senderEmail,
				senderNickName: inner.senderNickName,
				senderAvatar: inner.senderAvatar,
				timestamp: inner.timestamp
			}

			applyTypingSignal(inner.chat, user, inner.typingType)

			return
		}

		case "messageNew": {
			handleMessageNew(inner.msg)

			return
		}

		case "messageEdited": {
			const newContent = decryptedOrSkip(inner.newContent, "chat messageEdited")

			if (newContent === undefined) {
				return
			}

			const patch = { message: newContent, edited: true, editedTimestamp: inner.editedTimestamp }

			// An edit of a message whose own echo is still parked matches nothing in the caches below.
			amendOwnMessageEcho(inner.uuid, patch)

			// One notify batch, so the thread and the row's preview render the edit together.
			notifyManager.batch(() => {
				chatMessagesQueryPatch(inner.chat, inner.uuid, m => ({ ...m, ...patch }))
				chatsQueryPatchLastMessage(inner.uuid, m => ({ ...m, ...patch }))
			})

			return
		}

		case "messageDelete": {
			// Send-then-delete inside the reconcile window: the message's own echo is still parked, so it
			// is in no cache for the removal below to find and would re-appear when the park expires. The
			// delete is authoritative — drop the parked patch.
			const wasParked = cancelOwnMessageEcho(inner.uuid)
			// A read chat's thread is often not cached, so its row can be all that shows the message.
			const chatUuid = chatsQueryGet()?.find(c => c.lastMessage?.uuid === inner.uuid)?.uuid ?? findChatUuidForMessage(inner.uuid)

			if (chatUuid === undefined && !wasParked) {
				log.warn("socket", "chat messageDelete: message not in any cached thread", inner.uuid)
			}

			notifyManager.batch(() => {
				// Also with no chat to name: a page being read may hold the message.
				chatMessagesQueryPatch(chatUuid, inner.uuid, "delete")
				followDeletedMessage(inner.uuid)
			})

			return
		}

		case "messageEmbedDisabled": {
			amendOwnMessageEcho(inner.uuid, { embedDisabled: true })

			chatMessagesQueryPatch(findChatUuidForMessage(inner.uuid), inner.uuid, m => ({ ...m, embedDisabled: true }))

			return
		}

		case "conversationsNew": {
			// A chat introduced without a listChats — upsert it so opening it before the list refetches
			// resolves (the route + message query both read the list cache).
			chatsQueryUpsert(inner.chat)

			return
		}

		case "conversationNameEdited": {
			const name = decryptedOrSkip(inner.newName, "chat conversationNameEdited")

			if (name === undefined) {
				return
			}

			chatsQueryUpdate(prev => prev.map(c => (c.uuid === inner.chat ? { ...c, name } : c)))

			return
		}

		case "conversationParticipantNew": {
			chatsQueryUpdate(prev =>
				prev.map(c =>
					c.uuid === inner.chat
						? { ...c, participants: [...c.participants.filter(p => p.userId !== inner.participant.userId), inner.participant] }
						: c
				)
			)

			return
		}

		case "conversationParticipantLeft": {
			// The leaver is ourselves (left from another tab/device): the chat is gone for this
			// account — run the full local removal (the conversationDeleted path) instead of keeping
			// a chat whose participants no longer include us. Same fire-and-forget ownership as the
			// conversationDeleted arm below.
			const userId = accountQueryGet()?.id

			if (userId !== undefined && inner.userId === userId) {
				void handleConversationDeleted(inner.uuid).catch((e: unknown) => {
					log.error("socket", "conversationParticipantLeft self-removal threw", e)
				})

				return
			}

			chatsQueryUpdate(prev =>
				prev.map(c => (c.uuid === inner.uuid ? { ...c, participants: c.participants.filter(p => p.userId !== inner.userId) } : c))
			)

			return
		}

		case "conversationDeleted": {
			// Fire-and-forget: the purge is async (best-effort, never throws), and dispatch runs handlers
			// synchronously — the promise is owned here with its own catch, never surfaced up the sync seam.
			void handleConversationDeleted(inner.uuid).catch((e: unknown) => {
				log.error("socket", "conversationDeleted handler threw", e)
			})

			return
		}

		default: {
			// Exhaustive over the wasm ChatEvent union — a new variant fails to compile here until mapped.
			log.error("socket", "unhandled chat event", (inner as { type: string }).type)

			return
		}
	}
}

function handleMessageNew(msg: ChatMessage): void {
	const senderId = BigInt(msg.senderId)
	const userId = accountQueryGet()?.id
	const isOwn = userId !== undefined && senderId === userId
	const park = isOwn && sync.outboxRole !== "follower"
	// Snapshot focus NOW (at event time) — the delayed patch below runs later, by when the user may have
	// navigated away; the unread decision must reflect where they were when the message arrived.
	const focused = isChatFocused(msg.chat)

	// A new message from this sender supersedes their typing indicator.
	clearTypingForSender(msg.chat, senderId)

	const timeoutId = setTimeout(
		() => {
			// The parked copy carries any edit or embed-disable that arrived while it waited.
			const message = (park ? releaseOwnMessageEcho(msg.uuid) : undefined) ?? msg

			// One notify batch, so observers render both writes together: a render between them counts the
			// new message against the chat's old lastFocus, flashing an unread badge and the thread's New
			// divider in the open chat.
			notifyManager.batch(() => {
				// Dedup by SERVER uuid against the thread cache AND the reconciled outbox: if the message is
				// already present (our own send's commit reconciled the optimistic copy, or a prior echo
				// landed), leave it untouched instead of re-appending a duplicate.
				chatMessagesQueryAppend(msg.chat, prev =>
					prev.some(m => m.uuid === msg.uuid) ? prev : [...prev, message].sort(compareMessagesForDisplay)
				)

				// Always refresh lastMessage/timestamp; for a FOREIGN message in the FOCUSED chat, advance lastFocus so
				// the derived per-row unread stays false — unread accrues ONLY when the chat is not the open one —
				// and schedule the write that tells the server. An OWN message reads its chat wherever the user is by
				// now and needs no write: the client that sent it writes the read position. In a follower tab that is
				// the outbox's leader, so without this the chat stays unread in the very tab the reply was typed in.
				const current = chatsQueryGet()?.find(c => c.uuid === msg.chat)
				const advanceFocus = current !== undefined && (isOwn || focused) && msg.sentTimestamp > chatLastFocus(current)

				chatsQueryUpdate(prev =>
					prev.map(c =>
						c.uuid === msg.chat
							? {
									...c,
									lastMessage: newestMessage(c.lastMessage, message),
									...(advanceFocus ? { lastFocus: msg.sentTimestamp } : {})
								}
							: c
					)
				)

				if (advanceFocus && !isOwn) {
					scheduleChatFocusPersist(msg.chat)
				}

				// No separate unread-badge write is needed: the message landing in the cache above is what
				// the client-derived count re-reads on its next render — a foreign message in a non-focused
				// chat now satisfies isMessageUnread on its own, with no scalar to invalidate.
			})
		},
		park ? OWN_MESSAGE_RECONCILE_DELAY_MS : FOREIGN_MESSAGE_DELAY_MS
	)

	if (park) {
		parkOwnMessageEcho(msg, timeoutId)
	}
}

// Exported for the unit tests' purge-order assertion — awaited directly there since handleChatEvent fires
// it and returns synchronously.
export async function handleConversationDeleted(uuid: string): Promise<void> {
	// Cancel first: an own-message reconcile patch still pending for this chat would otherwise fire after
	// the purge below and recreate the message-cache slice it just emptied.
	cancelOwnMessageEchoesForChat(uuid)
	cancelChatFocusPersist(uuid)

	// Purge-first: drop the deleted chat's queued unsent messages, send errors and input draft
	// BEFORE the cache removal so a concurrent send loop never resolves + retries into a gone chat. Best-
	// effort (never throws).
	await purgeChatInflightState(uuid)

	// Drop any typing state for the gone chat.
	useChatTypingStore.getState().setTyping(prev => withoutKey(prev, uuid))

	// Cache removal — the open thread route resolves the chat from the list cache, so removing it here
	// re-renders that route to the select-a-conversation placeholder (the web nav-away: no imperative
	// navigation needed, unlike mobile's stack redirect). The messages go from memory and disk, after the row
	// and in the same notify batch, so the open thread never reads or renders them gone before the route drops it.
	notifyManager.batch(() => {
		chatsQueryRemove(uuid)
		removeQueriesAndPersisted(queryClient, chatMessagesQueryKey(uuid))
	})

	if (getFocusedChat() === uuid) {
		setFocusedChat(null)
	}
}

// ── Reconnect full-reconcile ──────────────────────────────────────────────
// The SDK owns the socket's own reconnect and surfaces it through this same event stream as a
// "reconnecting" then (on success) an "authSuccess". Reconciling happens ONLY on the authSuccess that
// FOLLOWS a reconnecting — never the initial post-login authSuccess (the list/thread are already fetching
// then). The reconnect drives two things: the chat disconnect indicator (the status store, flipped to
// "reconnecting" the moment the socket drops and back to "connected" on the recovering authSuccess), and
// a full authoritative resync — refetchChatsAndMessages pulls the list AND the messages of the open thread
// and of every chat that may hold unread messages, which is both the missed-events reconcile and the
// self-heal that keeps the client-derived unread count correct without depending on a flaky per-count
// endpoint. Exported for the unit tests' reconnect assertions.
let sawReconnecting = false

// A dropped socket may miss events, so cached chats and threads stop counting as current: a mount
// re-reads them until the resync (or its own fetch) does.
function markChatsUnsynced(): void {
	markChatsListUnsynced()
	markChatMessagesUnsynced()
}

// Session-scoped, like the memo in attachments.ts: a logout that lands mid-reconnect would otherwise
// leave this armed, and the NEXT account's first authSuccess would read as a recovery and fire a full
// resync it never needed. performLogout calls this; the synced markers are session state too.
export function resetSocketReconnectState(): void {
	sawReconnecting = false

	// A read-position write still pending belongs to the session that is ending.
	cancelChatFocusPersist()

	markChatsUnsynced()
}

export function handleReconnecting(): void {
	sawReconnecting = true

	markChatsUnsynced()

	useSocketStatusStore.getState().setStatus("reconnecting")
}

export function handleAuthSuccess(): void {
	if (!sawReconnecting) {
		return
	}

	sawReconnecting = false

	useSocketStatusStore.getState().setStatus("connected")

	void refetchChatsAndMessages()
}

// Registers the chat handlers on the generic bridge; returns the combined unregister fn. Called once by
// the authed shell's socket host, alongside the note handlers. The wasm "chat" arm carries `inner: any`
// (the duplicate ChatTyping declaration poisons ChatEvent — see ChatEventInner above), so the event is
// structurally assignable to our re-declared TypedChatSocketEvent with no cast, and handleChatEvent narrows
// off the real union from there. A throwing handler is already isolated by the bridge's own dispatch.
export function registerChatSocketHandlers(): () => void {
	const unregisterChat = registerSocketHandler("chat", handleChatEvent)

	const unregisterReconnecting = registerSocketHandler("reconnecting", handleReconnecting)
	const unregisterAuthSuccess = registerSocketHandler("authSuccess", handleAuthSuccess)

	return () => {
		unregisterChat()
		unregisterReconnecting()
		unregisterAuthSuccess()
	}
}
