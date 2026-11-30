import type * as sdk from "@filen/sdk-rs"
import {
	type BlockedUsers,
	chatMessageNotification,
	contactDisplayName,
	deriveBlockedUsers,
	EMPTY_BLOCKED_USERS,
	type NotificationChat,
	type NotificationContent,
	type NotificationMessage
} from "@filen/shared/chatNotification"
import {
	type FromNative,
	NOTIFICATION_TEXT_MAX_LENGTH,
	type NativeNotificationsConfig,
	type NativeNotificationTarget
} from "../shared/nativeProtocol.ts"

// The desktop app's chat and contact notifications, raised from the host's socket so no page has to stay alive for
// them. Main shows them (window focus, the sound pref, the click); the host decides whether a message is worth one and
// words it, with the rule the page used (@filen/shared/chatNotification). With chat notifications on, chats and blocked
// contacts are read once the listener authenticates (or chat notifications are switched on) and again after a
// reconnect, which is also when messages missed while the socket was down are caught up: one notification per chat
// whose last message is newer than the newest seen. Otherwise they are read
// lazily before a message that needs them after a sign that they may have changed: main's "stale" (the window was
// focused, where the user mutes and blocks) or a message for an unknown chat. Logs never carry message text, names or
// ids.

// The socket events read: messages and contact requests, what changes a known chat, and a drop.
export const NOTIFICATION_EVENT_TYPES = [
	"authSuccess",
	"reconnecting",
	"chatMessageNew",
	"chatConversationsNew",
	"chatConversationDeleted",
	"chatConversationNameEdited",
	"chatConversationParticipantNew",
	"chatConversationParticipantLeft",
	"contactRequestReceived"
]

export type NotifierClient = Pick<sdk.JsClient, "addEventListener" | "listChats" | "getBlockedContacts" | "toStringified">

export type HostNotification = Extract<FromNative, { t: "notification" }>

export interface NotifierDeps {
	post(message: HostNotification): void
	log: { info(message: string): void; warn(message: string): void }
	describe(error: unknown): string
	// The socket dropped (Reconnecting), and it signed in again after a drop: never for its first sign-in.
	onSocketDown?(): void
	onSocketUp?(): void
}

export interface Notifier {
	// The config main sent last; null before it sent any.
	configure(config: NativeNotificationsConfig): void
	// The client the listener runs on, once it exists.
	attach(client: NotifierClient): void
	// The chats or blocked contacts may have changed: read them again before the next message.
	stale(): void
	// Stops the listener for good (a shutdown, a revoked session).
	stop(): void
}

// The Node-API chat as the shared rule reads it.
export function notificationChat(chat: sdk.Chat): NotificationChat {
	return {
		name: chat.name,
		participants: chat.participants,
		muted: chat.muted,
		lastFocus: chat.lastFocus,
		undecryptable: chat.key === undefined
	}
}

export function notificationMessage(message: sdk.ChatMessage): NotificationMessage {
	return {
		senderId: message.inner.senderId,
		senderEmail: message.inner.senderEmail,
		senderNickName: message.inner.senderNickName,
		message: message.inner.message,
		sentTimestamp: message.sentTimestamp
	}
}

function clamp(text: string): string {
	return text.length <= NOTIFICATION_TEXT_MAX_LENGTH ? text : text.slice(0, NOTIFICATION_TEXT_MAX_LENGTH)
}

function hostNotification(target: NativeNotificationTarget, content: NotificationContent): HostNotification {
	return { t: "notification", target, title: clamp(content.title), body: clamp(content.body) }
}

export interface NotifierState {
	userId: bigint | undefined
	chats: Map<string, sdk.Chat>
	blocked: BlockedUsers
}

// A chat message's notification, or null: the adapter from the Node-API event to the shared rule.
export function chatNotificationFor(
	message: sdk.ChatMessage,
	state: NotifierState,
	config: NativeNotificationsConfig
): HostNotification | null {
	if (!config.chat) {
		return null
	}

	const chat = state.chats.get(message.chat)
	const content = chatMessageNotification(
		notificationMessage(message),
		chat === undefined ? undefined : notificationChat(chat),
		state.userId,
		state.blocked,
		config.labels
	)

	return content === null ? null : hostNotification({ kind: "chat", chat: message.chat }, content)
}

export function contactNotificationFor(request: sdk.ContactRequestReceived, config: NativeNotificationsConfig): HostNotification | null {
	if (!config.contact) {
		return null
	}

	return hostNotification(
		{ kind: "contactRequest", uuid: request.uuid },
		{
			title: config.labels.contactRequestTitle,
			body: contactDisplayName({ email: request.senderEmail, nickName: request.senderNickName })
		}
	)
}

// Applies a chat event that changes what is known of a chat; true when it was one.
export function applyChatChange(event: sdk.ChatEvent, state: NotifierState): boolean {
	switch (event.tag) {
		case "ConversationsNew": {
			const chat = event.inner[0].chat

			state.chats.set(chat.uuid, chat)

			return true
		}
		case "ConversationDeleted":
			state.chats.delete(event.inner[0].uuid)

			return true
		case "ConversationNameEdited": {
			const { chat: uuid, newName } = event.inner[0]
			const chat = state.chats.get(uuid)

			if (chat !== undefined && newName.tag === "Decrypted") {
				state.chats.set(uuid, { ...chat, name: newName.inner[0] })
			}

			return true
		}
		case "ConversationParticipantNew": {
			const { chat: uuid, participant } = event.inner[0]
			const chat = state.chats.get(uuid)

			if (chat !== undefined) {
				state.chats.set(uuid, {
					...chat,
					participants: [...chat.participants.filter(p => p.userId !== participant.userId), participant]
				})
			}

			return true
		}
		case "ConversationParticipantLeft": {
			const { uuid, userId } = event.inner[0]
			const chat = state.chats.get(uuid)

			if (userId === state.userId) {
				state.chats.delete(uuid)
			} else if (chat !== undefined) {
				state.chats.set(uuid, { ...chat, participants: chat.participants.filter(p => p.userId !== userId) })
			}

			return true
		}
		default:
			return false
	}
}

function wanted(config: NativeNotificationsConfig | null): boolean {
	return config !== null && (config.chat || config.contact)
}

export function createNotifier(deps: NotifierDeps): Notifier {
	let config: NativeNotificationsConfig | null = null
	let client: NotifierClient | null = null
	let stopped = false
	// The registration in flight or held; the handle is kept so it is not collected (that unregisters it).
	let listening: { abort: AbortController; handle: sdk.ListenerHandle | null } | null = null
	const state: NotifierState = { userId: undefined, chats: new Map(), blocked: EMPTY_BLOCKED_USERS }
	let fresh = false
	let refreshing: Promise<boolean> | null = null
	// Per chat, the newest message timestamp seen, live or listed: the catch-up notifies only what is newer.
	const seen = new Map<string, bigint>()
	// A read since the listener started filled seen; until then a reconnect only seeds.
	let seeded = false
	// A Reconnecting came since the last AuthSuccess.
	let dropped = false
	// The next read started after a reconnect notifies what was missed.
	let catchUpOwed = false
	// Counts the arming of catchUpOwed: a read clears it only when no reconnect armed it again while it read.
	let arms = 0
	// Chats heard live while a read is in flight: kept in seen though that listing may predate them.
	const heardDuringRead = new Set<string>()

	// Nothing heard without chat notifications is owed: the next read only seeds.
	function forgetSeeds(): void {
		seen.clear()
		heardDuringRead.clear()
		seeded = false
		catchUpOwed = false
	}

	function see(chat: string, sentTimestamp: bigint): void {
		const known = seen.get(chat)

		if (known === undefined || sentTimestamp > known) {
			seen.set(chat, sentTimestamp)
		}
	}

	function catchUp(): void {
		if (config === null || !config.chat) {
			return
		}

		for (const [uuid, chat] of state.chats) {
			const last = chat.lastMessage

			if (last !== undefined && last.sentTimestamp > (seen.get(uuid) ?? 0n)) {
				const notification = chatNotificationFor(last, state, config)

				if (notification !== null) {
					deps.post(notification)
				}
			}
		}
	}

	// Resolves to whether it read.
	function refresh(current: NotifierClient): Promise<boolean> {
		refreshing ??= (async () => {
			// Only a read started after the reconnect judges what was missed.
			const owed = catchUpOwed
			const armsAtStart = arms

			heardDuringRead.clear()

			try {
				state.userId ??= (await current.toStringified()).userId

				const [chats, blocked] = await Promise.all([current.listChats(), current.getBlockedContacts()])

				state.chats = new Map(chats.map(chat => [chat.uuid, chat]))
				state.blocked = blocked.length === 0 ? EMPTY_BLOCKED_USERS : deriveBlockedUsers(blocked)
				fresh = true

				if (listening !== null) {
					const rearmed = arms !== armsAtStart

					if (owed) {
						catchUp()
					}

					if (owed && !rearmed) {
						catchUpOwed = false
					}

					// A listing not judged while a reconnect armed the catch-up may hold missed messages: the read
					// chained after it seeds. Without chat notifications nothing seeds, as nothing is owed.
					if ((owed || !rearmed) && config?.chat === true) {
						// Deleted or left chats go; one heard live during the read may postdate this listing.
						for (const uuid of seen.keys()) {
							if (!state.chats.has(uuid) && !heardDuringRead.has(uuid)) {
								seen.delete(uuid)
							}
						}

						for (const [uuid, chat] of state.chats) {
							see(uuid, chat.lastMessage?.sentTimestamp ?? 0n)
						}

						seeded = true
					}
				}

				return true
			} catch (error) {
				// The next message tries again, and runs a catch-up still owed; this one is decided on what is known.
				deps.log.warn(`notifications: chats not read: ${deps.describe(error)}`)

				return false
			} finally {
				heardDuringRead.clear()
				refreshing = null
			}
		})()

		return refreshing
	}

	// A read that starts after now: one in flight may have listed the chats before the outage ended.
	function refreshForCatchUp(current: NotifierClient): Promise<boolean> {
		return refreshing === null ? refresh(current) : refreshing.then(() => refresh(current))
	}

	async function onMessage(current: NotifierClient, message: sdk.ChatMessage): Promise<void> {
		// Contact-only users never pay for chat reads; own messages need no chat list once the account is known.
		if (config === null || !config.chat || (state.userId !== undefined && message.inner.senderId === state.userId)) {
			return
		}

		if (!fresh || !state.chats.has(message.chat)) {
			await refresh(current)
		}

		if (listening === null || config === null) {
			return
		}

		const notification = chatNotificationFor(message, state, config)

		if (notification !== null) {
			deps.post(notification)
		}
	}

	function onEvent(current: NotifierClient, event: sdk.SocketEvent): void {
		if (listening === null || config === null) {
			return
		}

		switch (event.tag) {
			case "AuthSuccess":
				// What changed while it was down was not heard.
				fresh = false

				// Without a seed there is nothing to judge against: this read only seeds, so a seed read that
				// failed at start never turns into a burst of old unread messages.
				if (dropped && seeded && config.chat) {
					catchUpOwed = true
					arms++
				}

				if (dropped) {
					dropped = false
					deps.onSocketUp?.()
				}

				// Contact-only users keep reading nothing here.
				if (config.chat) {
					void refreshForCatchUp(current)
				}

				return
			case "Reconnecting":
				dropped = true
				deps.onSocketDown?.()

				return
			case "Chat": {
				const inner = event.inner[0].inner

				if (inner.tag === "MessageNew") {
					const msg = inner.inner[0].msg

					// Before deciding: a live message stands in for its chat's owed catch-up.
					see(msg.chat, msg.sentTimestamp)

					if (refreshing !== null) {
						heardDuringRead.add(msg.chat)
					}

					void onMessage(current, msg)
				} else {
					applyChatChange(inner, state)

					// A chat the user was just added to arrives without its last message: what was sent before the
					// join is history, never a missed message for the catch-up.
					if (inner.tag === "ConversationsNew" && config.chat) {
						const chat = inner.inner[0].chat

						see(chat.uuid, chat.created)

						if (refreshing !== null) {
							heardDuringRead.add(chat.uuid)
						}
					}
				}

				return
			}
			case "Contact": {
				const inner = event.inner[0].inner

				if (inner.tag === "ContactRequestReceived") {
					const notification = contactNotificationFor(inner.inner[0], config)

					if (notification !== null) {
						deps.post(notification)
					}
				}

				return
			}
			default:
				return
		}
	}

	function stopListening(): void {
		if (listening === null) {
			return
		}

		listening.abort.abort()
		listening.handle?.uniffiDestroy()
		listening = null
		// Not heard while off: read again once on, and nothing is owed.
		fresh = false
		forgetSeeds()
		dropped = false
		deps.log.info("notifications: listener stopped")
	}

	function startListening(current: NotifierClient): void {
		const registration: { abort: AbortController; handle: sdk.ListenerHandle | null } = {
			abort: new AbortController(),
			handle: null
		}

		listening = registration
		current
			.addEventListener(
				{
					onEvent: event => {
						onEvent(current, event)
					}
				},
				NOTIFICATION_EVENT_TYPES,
				{ signal: registration.abort.signal }
			)
			.then(
				handle => {
					if (listening === registration) {
						registration.handle = handle
						deps.log.info("notifications: listener started")
					} else {
						handle.uniffiDestroy()
					}
				},
				(error: unknown) => {
					if (listening === registration) {
						listening = null
						deps.log.warn(`notifications: listener not started: ${deps.describe(error)}`)
					}
				}
			)
	}

	function apply(): void {
		if (stopped || client === null || !wanted(config)) {
			stopListening()
		} else if (listening === null) {
			startListening(client)
		}
	}

	return {
		configure: next => {
			const chatBefore = config?.chat === true

			config = next

			if (chatBefore && !next.chat) {
				forgetSeeds()
			}

			apply()

			// Switched on under a listener that authenticated already: seed now, as at its start.
			if (!chatBefore && next.chat && client !== null && listening !== null && listening.handle !== null) {
				void refresh(client)
			}
		},
		attach: next => {
			client = next
			apply()
		},
		stale: () => {
			fresh = false
		},
		stop: () => {
			stopped = true
			apply()
		}
	}
}
