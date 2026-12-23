import { ChatEvent_Tags, ChatTypingType, MaybeEncryptedUniffi_Tags, SocketEvent_Tags, type ChatMessage, type SocketEvent } from "@filen/sdk-rs"
import useChatsStore, { olderMessagesChatUuid, type Typing } from "@/features/chats/store/useChats.store"
import { chatMessagesQueryUpdate, chatMessagesQueryPatchReads, chatMessagesQueryGet } from "@/features/chats/queries/useChatMessages.query"
import { chatsQueryGet, chatsQueryUpdate, replaceChatInCache } from "@/features/chats/queries/useChats.query"
import { wrapChat, wrapQueryMessage, isOptimisticCopy } from "@/features/chats/chatsWrap"
import events from "@/lib/events"
import { purgeChatInflightState } from "@/features/chats/chatsInflight"
import { dropChatFromCachesDeferred, newestCachedMessage, patchChatMessage } from "@/features/chats/chats"
import parkedOwnMessages from "@/features/chats/parkedOwnMessages"
import { cancelReadPositionWrite, isChatWatched, scheduleReadPositionWrite } from "@/features/chats/watchedChat"
import logger from "@/lib/logger"
import auth from "@/lib/auth"
import { newestMessage } from "@filen/shared"

export type ChatSocketEvent = Extract<SocketEvent, { tag: typeof SocketEvent_Tags.Chat }>

// Keyed by `${chatUuid}:${senderId}` — NOT by senderId alone. The same sender can be typing in
// multiple chats at once (group chats), so a global-per-sender key would let a Typing/MessageNew
// event in one chat cancel/overwrite the auto-clear watchdog armed for that sender in another chat,
// stranding a "typing…" indicator forever when the first chat's Typing.Up is dropped.
export const chatTypingTimeoutsRef: Record<string, NodeJS.Timeout> = {}

function typingTimeoutKey(chatUuid: string, senderId: bigint): string {
	return `${chatUuid}:${senderId}`
}

function clearTypingTimeout(chatUuid: string, senderId: bigint): void {
	const key = typingTimeoutKey(chatUuid, senderId)

	clearTimeout(chatTypingTimeoutsRef[key])
	delete chatTypingTimeoutsRef[key]
}

function withoutTypingSender(prev: Record<string, Typing>, chatUuid: string, senderId: bigint): Record<string, Typing> {
	return {
		...prev,
		[chatUuid]: (prev[chatUuid] ?? []).filter(t => t.senderId !== senderId)
	}
}

function findChatByMessageUuid(uuid: string) {
	return chatsQueryGet()?.find(c => chatMessagesQueryGet({ uuid: c.uuid })?.some(m => m.inner.uuid === uuid))
}

// Removes every local trace of a chat this account can no longer access — shared by
// ConversationDeleted and by ConversationParticipantLeft when the leaver is ourselves (left from
// another device/session). Returns false when the chats query doesn't know the chat (the inflight
// purge still runs).
async function removeChatLocally(uuid: string): Promise<boolean> {
	parkedOwnMessages.cancelForChat(uuid)
	cancelReadPositionWrite(uuid)

	// Purge the chat's queued unsent messages, send errors and input drafts immediately —
	// the sync must never retry into a deleted chat, and a disk-restored queue could reference a
	// chat the query cache doesn't even know about, so this runs unconditionally before the cache
	// lookup below. Best-effort (never throws).
	await purgeChatInflightState(uuid)

	const chats = chatsQueryGet()
	const chat = chats?.find(c => c.uuid === uuid)

	if (!chat) {
		return false
	}

	events.emit("chatConversationDeleted", {
		uuid
	})

	// Purge the chat from the selection immediately so the list selection state (header count,
	// deselect-all condition, bulk ops) never targets a non-existent conversation while the user
	// stays on the chats tab. The query cache removal below is deferred, but the selection must
	// not lag behind.
	useChatsStore.getState().removeFromSelection([uuid])

	dropChatFromCachesDeferred(uuid)

	return true
}

export async function handleChatEvent({ event }: { event: ChatSocketEvent }): Promise<void> {
	// Read at entry so the delayed MessageNew callbacks keep event-time identity. Null (not signed in yet) never matches.
	const userId = auth.currentUserId()
	const [eventInner] = event.inner

	switch (eventInner.inner.tag) {
		case ChatEvent_Tags.Typing: {
			const [inner] = eventInner.inner.inner
			const timeoutKey = typingTimeoutKey(inner.chat, inner.senderId)

			clearTypingTimeout(inner.chat, inner.senderId)

			useChatsStore.getState().setTyping(prev => {
				switch (inner.typingType) {
					case ChatTypingType.Down: {
						chatTypingTimeoutsRef[timeoutKey] = setTimeout(() => {
							delete chatTypingTimeoutsRef[timeoutKey]

							useChatsStore.getState().setTyping(prev => withoutTypingSender(prev, inner.chat, inner.senderId))
						}, 10000)

						const current = prev[inner.chat]

						// Already the last typer: keeping the array identity spares the useShallow readers a re-render per keystroke.
						if (current !== undefined && current[current.length - 1]?.senderId === inner.senderId) {
							return prev
						}

						return {
							...prev,
							[inner.chat]: [...(prev[inner.chat] ?? []).filter(t => t.senderId !== inner.senderId), inner]
						}
					}

					case ChatTypingType.Up: {
						return withoutTypingSender(prev, inner.chat, inner.senderId)
					}
				}
			})

			break
		}

		case ChatEvent_Tags.MessageNew: {
			const [inner] = eventInner.inner.inner

			clearTypingTimeout(inner.msg.chat, inner.msg.inner.senderId)

			useChatsStore.getState().setTyping(prev => withoutTypingSender(prev, inner.msg.chat, inner.msg.inner.senderId))

			const isOwn = userId === inner.msg.inner.senderId
			// At event time: the user may have left the chat by the time the message is applied.
			const watched = !isOwn && isChatWatched(inner.msg.chat)

			const timeoutId = setTimeout(
				() => {
					// The held-back copy carries any edit or embed change that arrived while it waited.
					const msg = (isOwn ? parkedOwnMessages.release(inner.msg.inner.uuid) : undefined) ?? inner.msg

					const applyToThread = () => {
						// The own echo usually lands after chats.sendMessage already reconciled the committed message;
						// skipping the no-op update spares a full persist of the messages array.
						if (isOwn && chatMessagesQueryGet({ uuid: msg.chat })?.some(m => m.inner.uuid === msg.inner.uuid) === true) {
							return
						}

						chatMessagesQueryUpdate({
							params: {
								uuid: msg.chat
							},
							// Dedupe by server uuid: if the message is already present (e.g. chats.sendMessage already
							// reconciled the optimistic in-flight copy into the cache for our own message), leave it
							// untouched instead of removing and re-appending it, which would cause a brief duplicate.
							updater: prev => {
								if (prev.some(m => m.inner.uuid === msg.inner.uuid)) {
									return prev
								}

								const committed = wrapQueryMessage(msg)

								// Slow own send (longer than the 3s self-delay): the optimistic copy still
								// carries its inflight uuid, invisible to the server-uuid dedupe above — swap
								// the first matching in-flight copy (same sender + content as SENT, whatever an
								// edit made of it since) for the committed message instead of appending a
								// duplicate. sendMessage's post-commit reconcile later drops either shape
								// idempotently.
								if (isOwn) {
									const inflightIndex = prev.findIndex(
										m => isOptimisticCopy(m) && m.inner.senderId === userId && m.inner.message === inner.msg.inner.message
									)

									if (inflightIndex !== -1) {
										return prev.map((m, index) => (index === inflightIndex ? committed : m))
									}
								}

								return [...prev, committed]
							}
						})
					}

					const applyToChat = () => {
						const live = chatsQueryGet()?.find(c => c.uuid === msg.chat)
						const read = watched && live !== undefined && (live.lastFocus === undefined || msg.sentTimestamp > live.lastFocus)

						// Same uuid: the preview already holds this message, so skip the full chats-list persist.
						if (!read && live?.lastMessage?.inner.uuid === msg.inner.uuid) {
							return
						}

						chatsQueryUpdate({
							updater: prev =>
								prev.map(c =>
									c.uuid === msg.chat
										? {
												...c,
												// The delayed self-delivery (3s) can land after a peer's newer message
												lastMessage: newestMessage(c.lastMessage, msg),
												...(read ? { lastFocus: msg.sentTimestamp } : {})
											}
										: c
								)
						})

						if (read) {
							scheduleReadPositionWrite(msg.chat)
						}
					}

					// The read position moves before the message lands: the other way round it counts as unread for a moment.
					if (watched) {
						applyToChat()
						applyToThread()

						return
					}

					applyToThread()

					// No longer held back, so nothing may come between the two writes: a delete would miss the second.
					if (isOwn) {
						applyToChat()

						return
					}

					// Update messages query first, then chats query to ensure our unread count logic works correctly
					setTimeout(applyToChat, 1)
				},
				// We delay this slightly to ensure local updates process first when sending a message
				isOwn ? 3000 : 1
			)

			if (isOwn) {
				parkedOwnMessages.park(inner.msg, timeoutId)
			}

			break
		}

		case ChatEvent_Tags.ConversationNameEdited: {
			const [inner] = eventInner.inner.inner

			switch (inner.newName.tag) {
				case MaybeEncryptedUniffi_Tags.Decrypted: {
					const [name] = inner.newName.inner

					chatsQueryUpdate({
						updater: prev =>
							prev.map(c =>
								c.uuid === inner.chat
									? {
											...c,
											name
										}
									: c
							)
					})

					break
				}

				default: {
					logger.warn("chats", "ConversationNameEdited: received encrypted name, skipping cache update", { chatUuid: inner.chat })
				}
			}

			break
		}

		case ChatEvent_Tags.MessageEdited: {
			const [inner] = eventInner.inner.inner

			switch (inner.newContent.tag) {
				case MaybeEncryptedUniffi_Tags.Decrypted: {
					const [newContent] = inner.newContent.inner

					const patch = <M extends ChatMessage>(m: M): M => ({
						...m,
						edited: true,
						editedTimestamp: inner.editedTimestamp,
						inner: {
							...m.inner,
							message: newContent
						}
					})

					// An own message still held back is in no cache for the writes below to find.
					parkedOwnMessages.amend(inner.uuid, patch)

					patchChatMessage({
						chatUuid: inner.chat,
						messageUuid: inner.uuid,
						patch
					})

					// If the edited message is the chat's lastMessage, the chats-list preview reads it from the
					// SEPARATE chats query — mirror the new content there too, or the list keeps the old text.
					chatsQueryUpdate({
						updater: prev =>
							prev.map(c =>
								c.uuid === inner.chat && c.lastMessage?.inner.uuid === inner.uuid
									? {
											...c,
											lastMessage: patch(c.lastMessage)
										}
									: c
							)
					})

					break
				}

				default: {
					logger.warn("chats", "MessageEdited: received encrypted content, skipping cache update", {
						chatUuid: inner.chat,
						msgUuid: inner.uuid
					})
				}
			}

			break
		}

		case ChatEvent_Tags.MessageDelete: {
			const [inner] = eventInner.inner.inner

			// Held back, it would be appended after this delete. The send may have cached it as well.
			const wasParked = parkedOwnMessages.cancel(inner.uuid)
			const chat = findChatByMessageUuid(inner.uuid)

			if (!chat) {
				chatMessagesQueryPatchReads(inner.uuid, "delete")

				// Only an open screen's older pages hold it; the query and chat preview never did.
				if (olderMessagesChatUuid(useChatsStore.getState().olderMessages, inner.uuid) === undefined) {
					if (!wasParked) {
						logger.warn("chats", "MessageDelete: message not found in cache", { msgUuid: inner.uuid })
					}

					break
				}

				useChatsStore.getState().patchOlderMessage(inner.uuid, "delete")

				break
			}

			patchChatMessage({
				chatUuid: chat.uuid,
				messageUuid: inner.uuid,
				patch: "delete"
			})

			// If the deleted message was the chat's lastMessage, the chats-list preview (a SEPARATE query)
			// would keep showing the deleted text — recompute it to the newest remaining message (or null).
			if (chat.lastMessage?.inner.uuid === inner.uuid) {
				const lastMessage = newestCachedMessage(chat.uuid)

				chatsQueryUpdate({
					updater: prev => prev.map(c => (c.uuid === chat.uuid ? { ...c, lastMessage } : c))
				})
			}

			break
		}

		case ChatEvent_Tags.MessageEmbedDisabled: {
			const [inner] = eventInner.inner.inner

			const patch = <M extends ChatMessage>(m: M): M => ({
				...m,
				embedDisabled: true
			})

			parkedOwnMessages.amend(inner.uuid, patch)

			const chat = findChatByMessageUuid(inner.uuid)

			if (!chat) {
				chatMessagesQueryPatchReads(inner.uuid, patch)

				// Only an open screen's older pages can still hold it.
				useChatsStore.getState().patchOlderMessage(inner.uuid, patch)

				break
			}

			patchChatMessage({
				chatUuid: chat.uuid,
				messageUuid: inner.uuid,
				patch
			})

			break
		}

		case ChatEvent_Tags.ConversationsNew: {
			const [inner] = eventInner.inner.inner

			const chat = wrapChat(inner.chat)

			chatsQueryUpdate({
				updater: prev => [...(prev ?? []).filter(c => c.uuid !== chat.uuid), chat]
			})

			break
		}

		case ChatEvent_Tags.ConversationDeleted: {
			const [inner] = eventInner.inner.inner

			if (!(await removeChatLocally(inner.uuid))) {
				logger.warn("chats", "ConversationDeleted: chat not in cache", { chatUuid: inner.uuid })
			}

			break
		}

		case ChatEvent_Tags.ConversationParticipantLeft: {
			const [inner] = eventInner.inner.inner

			// The leaver is ourselves (left from another device/session): the chat is gone for
			// this account — remove it locally like a deletion. Keeping it would render a chat
			// whose participants no longer include us (send silently no-ops, leave/selection
			// gating breaks).
			if (inner.userId === userId) {
				await removeChatLocally(inner.uuid)

				break
			}

			const chats = chatsQueryGet()
			const chat = chats?.find(c => c.uuid === inner.uuid)

			if (!chat) {
				break
			}

			const updatedChat = {
				...chat,
				participants: chat.participants.filter(p => p.userId !== inner.userId)
			}

			replaceChatInCache(updatedChat)

			break
		}

		case ChatEvent_Tags.ConversationParticipantNew: {
			const [inner] = eventInner.inner.inner

			const chats = chatsQueryGet()
			const chat = chats?.find(c => c.uuid === inner.chat)

			if (!chat) {
				break
			}

			const updatedChat = {
				...chat,
				participants: [...chat.participants.filter(p => p.userId !== inner.participant.userId), inner.participant]
			}

			replaceChatInCache(updatedChat)

			break
		}

		default: {
			logger.error("chats", "Unhandled chat event", { tag: (eventInner.inner as { tag: string }).tag })

			throw new Error("Unhandled chat event")
		}
	}
}
