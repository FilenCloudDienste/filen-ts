import auth from "@/lib/auth"
import { ensureDotFilenSubdirectory } from "@/lib/dotFilenDirectory"
import { type ChatMessagePartial, type ChatTypingType, type Contact, type ChatParticipant, AnyNormalDir } from "@filen/sdk-rs"
import { type Chat, type ChatMessage, type DriveItem } from "@/types"
import { chatsQueryUpdate, chatsQueryFetch, chatsQueryGet, chatsQueryPatch } from "@/features/chats/queries/useChats.query"
import {
	chatMessagesQueryUpdate,
	chatMessagesQueryPatchReads,
	chatMessagesQueryFetch,
	chatMessagesQueryGet,
	chatMessagesQueryIsActive
} from "@/features/chats/queries/useChatMessages.query"
import { cachedMessagesMatchLastMessage } from "@/features/chats/chatSelectors"
import { wrapChat, wrapMessage, withoutInflight } from "@/features/chats/chatsWrap"
import { CHAT_VIDEO_FRAME_WIDTH } from "@/features/chats/videoFrameWidth"
import { DOT_FILEN_SUBDIRS, Semaphore, run, newestMessage, type Result } from "@filen/shared"
import transfers from "@/features/transfers/transfers"
import drive from "@/features/drive/drive"
import { unwrapFileMeta, unwrappedFileIntoDriveItem, makeDriveItemPublicLink } from "@/lib/sdkUnwrap"
import * as FileSystem from "expo-file-system"
import { purgeChatInflightState } from "@/features/chats/chatsInflight"
import parkedOwnMessages from "@/features/chats/parkedOwnMessages"
import useChatsStore, { applyChatMessagePatch, type ChatMessagePatch } from "@/features/chats/store/useChats.store"
import logger from "@/lib/logger"
import { uploadQuotaRefusal } from "@/features/transfers/quota"
import { toSignalOpts } from "@/lib/signals"
import { uploadNameOrOwn } from "@/lib/uploadNames"

// Deferred so the chat _layout redirect doesn't fire while the removed chat is still on screen,
// which janks the navigation stack.
const CHAT_CACHE_REMOVAL_DELAY_MS = 3000

export function dropChatFromCachesDeferred(uuid: string): void {
	setTimeout(() => {
		chatsQueryUpdate({
			updater: prev => prev.filter(c => c.uuid !== uuid)
		})

		chatMessagesQueryUpdate({
			params: {
				uuid
			},
			updater: () => []
		})
	}, CHAT_CACHE_REMOVAL_DELAY_MS)
}

// Older paginated pages live outside the query, so every per-message patch has to reach both, and a page of
// them still being read.
export function patchChatMessage({ chatUuid, messageUuid, patch }: { chatUuid: string; messageUuid: string; patch: ChatMessagePatch }): void {
	chatMessagesQueryUpdate({
		params: {
			uuid: chatUuid
		},
		updater: prev => applyChatMessagePatch(prev, messageUuid, patch)
	})

	chatMessagesQueryPatchReads(messageUuid, patch)

	useChatsStore.getState().patchOlderMessage(messageUuid, patch)
}

// The chat's newest message still cached, e.g. for the list once its last one is deleted.
export function newestCachedMessage(chatUuid: string): ChatMessage | undefined {
	return chatMessagesQueryGet({ uuid: chatUuid })?.reduce<ChatMessage | undefined>(
		(latest, m) => (!latest || m.sentTimestamp > latest.sentTimestamp ? m : latest),
		undefined
	)
}

// `errors` holds what failed beside the links that were created.
type GeneratedLinks = {
	links: string[]
	errors: unknown[]
}

function collectLinks(results: Result<string[]>[]): GeneratedLinks {
	return {
		links: results.flatMap(result => (result.success ? result.data : [])),
		errors: results.flatMap(result => (result.success ? [] : [result.error]))
	}
}

class Chats {
	private readonly refetchChatsAndMessagesMutex: Semaphore = new Semaphore(1)

	public async listBefore({ chat, before, signal }: { chat: Chat; before: bigint; signal?: AbortSignal }): Promise<ChatMessage[]> {
		const { authedSdkClient } = await auth.getSdkClients()

		const messages = await authedSdkClient.listMessagesBefore(
			chat,
			before,
			toSignalOpts(signal)
		)

		return messages.map(wrapMessage)
	}

	public async sendMessage({
		chat,
		message,
		replyTo,
		signal,
		inflightId
	}: {
		chat: Chat
		message: string
		replyTo?: ChatMessagePartial
		signal?: AbortSignal
		inflightId: string
	}) {
		const { authedSdkClient } = await auth.getSdkClients()

		// sendChatMessage is the single commit boundary: once it resolves the message is
		// irreversibly accepted server-side and carried back on the returned chat's lastMessage.
		// Everything after this point must be best-effort and never re-throw, otherwise the
		// inflight retry path (sync.tsx) would re-send the already-committed message and create
		// a peer-visible duplicate (no client-supplied id means each retry is a brand-new message).
		chat = wrapChat(
			await authedSdkClient.sendChatMessage(
				chat,
				message,
				replyTo,
				toSignalOpts(signal)
			)
		)

		// The committed message is carried back on the returned chat's lastMessage.
		const sdkLastMessage = chat.lastMessage
		const lastMessage = sdkLastMessage ? wrapMessage(sdkLastMessage) : null

		// Reconcile the query cache immediately off the committed chat: drop the optimistic
		// in-flight copy (matched by inflightId) and any prior copy of the same server uuid,
		// then append the committed message.
		if (lastMessage) {
			chatsQueryPatch(chat.uuid, live => ({
				lastMessage: newestMessage(live.lastMessage, lastMessage)
			}))

			chatMessagesQueryUpdate({
				params: {
					uuid: chat.uuid
				},
				updater: prev => [
					...prev.filter(m => m.inner.uuid !== lastMessage.inner.uuid && m.inflightId !== inflightId),
					{
						...lastMessage,
						inflightId
					}
				]
			})
		} else {
			// No committed message on the returned chat (unexpected SDK state) — still drop the
			// optimistic in-flight copy so the inflight queue can be cleared and the send is not retried.
			logger.error("chats", "sendMessage: no lastMessage on committed chat", { chatUuid: chat.uuid, inflightId })

			chatMessagesQueryUpdate({
				params: {
					uuid: chat.uuid
				},
				updater: prev => prev.filter(m => m.inflightId !== inflightId)
			})
		}

		// Marking the chat read is the caller's (sync.tsx), once the committed message is off the persisted
		// queue: awaited here, an app killed during those round trips would send the message again.
		return {
			chat,
			message: lastMessage
		}
	}

	public async sendTyping({ chat, type, signal }: { chat: Chat; type: ChatTypingType; signal?: AbortSignal }) {
		const { authedSdkClient } = await auth.getSdkClients()

		return await authedSdkClient.sendTypingSignal(
			chat,
			type,
			toSignalOpts(signal)
		)
	}

	public async deleteMessage({ chat, message, signal }: { chat: Chat; message: ChatMessage; signal?: AbortSignal }) {
		const { authedSdkClient } = await auth.getSdkClients()
		const messageUuid = message.inner.uuid
		// The SDK looks the new last message up only when the chat it was given ended at the deleted one.
		const sdkHasLastMessage = chat.lastMessage?.inner.uuid === messageUuid

		chat = wrapChat(
			await authedSdkClient.deleteMessage(
				chat,
				message,
				toSignalOpts(signal)
			)
		)

		const { uuid, lastMessage } = chat

		// Sent moments ago, its own echo may still be held back and would append it again.
		parkedOwnMessages.cancel(messageUuid)

		patchChatMessage({
			chatUuid: uuid,
			messageUuid,
			patch: "delete"
		})

		chatsQueryPatch(uuid, live =>
			live.lastMessage?.inner.uuid === messageUuid
				? {
						lastMessage: sdkHasLastMessage ? lastMessage : newestCachedMessage(uuid)
					}
				: {}
		)

		return chat
	}

	public async editMessage({
		chat,
		message,
		newMessage,
		signal
	}: {
		chat: Chat
		message: ChatMessage
		newMessage: string
		signal?: AbortSignal
	}) {
		if (message.inner.message === newMessage) {
			return message
		}

		const { authedSdkClient } = await auth.getSdkClients()

		message = wrapMessage(
			await authedSdkClient.editMessage(
				chat,
				message,
				newMessage,
				toSignalOpts(signal)
			)
		)

		chatsQueryUpdate({
			updater: prev =>
				prev.map(c =>
					c.uuid === chat.uuid
						? {
								...c,
								lastMessage: c.lastMessage?.inner.uuid === message.inner.uuid ? message : c.lastMessage
							}
						: c
				)
		})

		const edited = withoutInflight(message)

		patchChatMessage({
			chatUuid: chat.uuid,
			messageUuid: message.inner.uuid,
			patch: () => edited
		})

		return message
	}

	public async disableMessageEmbed({ message, signal }: { message: ChatMessage; signal?: AbortSignal }) {
		if (message.embedDisabled) {
			return message
		}

		const { authedSdkClient } = await auth.getSdkClients()

		message = wrapMessage(
			await authedSdkClient.disableMessageEmbed(
				message,
				toSignalOpts(signal)
			)
		)

		const disabled = withoutInflight(message)

		patchChatMessage({
			chatUuid: message.chat,
			messageUuid: message.inner.uuid,
			patch: () => disabled
		})

		return message
	}

	public async rename({ chat, newName, signal }: { chat: Chat; newName: string; signal?: AbortSignal }) {
		if (chat.name === newName || newName.trim().length === 0) {
			return chat
		}

		const { authedSdkClient } = await auth.getSdkClients()

		chat = wrapChat(
			await authedSdkClient.renameChat(
				chat,
				newName,
				toSignalOpts(signal)
			)
		)

		const { name } = chat

		chatsQueryPatch(chat.uuid, () => ({
			name
		}))

		return chat
	}

	public async leave({ chat, signal }: { chat: Chat; signal?: AbortSignal }) {
		const { authedSdkClient } = await auth.getSdkClients()

		await authedSdkClient.leaveChat(
			chat,
			toSignalOpts(signal)
		)

		// Purge the chat's queued unsent messages, send errors and input drafts immediately —
		// the sync must never retry into a chat we just left. Best-effort (never throws).
		await purgeChatInflightState(chat.uuid)

		dropChatFromCachesDeferred(chat.uuid)
	}

	public async delete({ chat, signal }: { chat: Chat; signal?: AbortSignal }) {
		const { authedSdkClient } = await auth.getSdkClients()

		await authedSdkClient.deleteChat(
			chat,
			toSignalOpts(signal)
		)

		// Purge the chat's queued unsent messages, send errors and input drafts immediately —
		// the sync must never retry into a deleted chat. Best-effort (never throws).
		await purgeChatInflightState(chat.uuid)

		dropChatFromCachesDeferred(chat.uuid)
	}

	public async mute({ chat, signal, mute }: { chat: Chat; signal?: AbortSignal; mute: boolean }) {
		if (chat.muted === mute) {
			return chat
		}

		const { authedSdkClient } = await auth.getSdkClients()

		chat = wrapChat(
			await authedSdkClient.muteChat(
				chat,
				mute,
				toSignalOpts(signal)
			)
		)

		const { muted } = chat

		chatsQueryPatch(chat.uuid, () => ({
			muted
		}))

		return chat
	}

	public async create({ contacts, signal }: { contacts: Contact[]; signal?: AbortSignal }) {
		const { authedSdkClient } = await auth.getSdkClients()

		const chat = wrapChat(
			await authedSdkClient.createChat(
				contacts,
				toSignalOpts(signal)
			)
		)

		chatsQueryUpdate({
			updater: prev => [...prev.filter(c => c.uuid !== chat.uuid), chat]
		})

		return chat
	}

	public async addParticipants({ chat, contacts, signal }: { chat: Chat; contacts: Contact[]; signal?: AbortSignal }) {
		// Skip contacts already in the chat; if none remain, touch neither the SDK nor the cache.
		const toAdd = contacts.filter(contact => !chat.participants.find(p => p.userId === contact.userId))

		if (toAdd.length === 0) {
			return chat
		}

		const { authedSdkClient } = await auth.getSdkClients()

		// Sequential by design: each add threads the previous result, so the returned chat and the single
		// cache write below hold EVERY new participant.
		let updated = chat

		try {
			for (const contact of toAdd) {
				updated = wrapChat(
					await authedSdkClient.addChatParticipant(
						updated,
						contact,
						toSignalOpts(signal)
					)
				)
			}
		} finally {
			// Also on a partial failure: the participants already added are in the chat.
			if (updated !== chat) {
				const added = updated.participants.filter(p => toAdd.some(contact => contact.userId === p.userId))

				chatsQueryPatch(chat.uuid, live => ({
					participants: [...live.participants, ...added.filter(p => !live.participants.some(l => l.userId === p.userId))]
				}))
			}
		}

		return updated
	}

	public async removeParticipant({ chat, participant, signal }: { chat: Chat; participant: ChatParticipant; signal?: AbortSignal }) {
		if (!chat.participants.find(p => p.userId === participant.userId)) {
			return chat
		}

		const { authedSdkClient } = await auth.getSdkClients()

		chat = wrapChat(
			await authedSdkClient.removeChatParticipant(
				chat,
				participant.userId,
				toSignalOpts(signal)
			)
		)

		// Never the returned list: in a bulk removal each answer lacks only its own participant.
		chatsQueryPatch(chat.uuid, live => ({
			participants: live.participants.filter(p => p.userId !== participant.userId)
		}))

		return chat
	}

	public async markRead({ chat, signal }: { chat: Chat; signal?: AbortSignal }): Promise<void> {
		const { authedSdkClient } = await auth.getSdkClients()

		await authedSdkClient.markChatRead(
			chat,
			toSignalOpts(signal)
		)
	}

	// A chat only reads as read once both the server read marker and the focus time move.
	public async markAsRead({ chat, signal }: { chat: Chat; signal?: AbortSignal }): Promise<void> {
		await Promise.all([
			this.updateLastFocusTimesNow({
				chats: [chat],
				signal
			}),
			this.markRead({
				chat,
				signal
			})
		])
	}

	public async updateLastFocusTimesNow({ chats, signal }: { chats: Chat[]; signal?: AbortSignal }) {
		const { authedSdkClient } = await auth.getSdkClients()

		chats = (
			await authedSdkClient.updateLastChatFocusTimesNow(
				chats,
				toSignalOpts(signal)
			)
		).map(wrapChat)

		// Each returned chat is the one passed in with its focus time moved, so only that is taken: a message
		// that landed during the call stays the row's lastMessage. Only forward: a list read during the call
		// may hold another device's later one.
		const focusTimes = new Map(chats.map(chat => [chat.uuid, chat.lastFocus]))

		chatsQueryUpdate({
			updater: prev =>
				prev.map(c => {
					const lastFocus = focusTimes.get(c.uuid)

					return lastFocus !== undefined && (c.lastFocus === undefined || lastFocus > c.lastFocus)
						? {
								...c,
								lastFocus
							}
						: c
				})
		})

		return chats
	}

	// The listing is always re-read (read state, mute and lastMessage carry no socket event while
	// disconnected); a chat's message page when its lastMessage moved away from the cached one, or
	// when the chat is open: older edits/deletes in an unchanged chat otherwise wait for the chat's
	// next opening, and an open chat's screen shows them now.
	public async refetchChatsAndMessages() {
		await run(
			async defer => {
				await this.refetchChatsAndMessagesMutex.acquire()

				defer(() => {
					this.refetchChatsAndMessagesMutex.release()
				})

				const chats = await chatsQueryFetch()

				await Promise.all(
					chats
						.filter(
							chat =>
								chatMessagesQueryIsActive({
									uuid: chat.uuid
								}) ||
								!cachedMessagesMatchLastMessage(
									chat,
									chatMessagesQueryGet({
										uuid: chat.uuid
									})
								)
						)
						.map(chat =>
							// The fresh chat by value, so the read never depends on the list query's current contents.
							chatMessagesQueryFetch({
								uuid: chat.uuid,
								chat
							})
						)
				)
			},
			{
				throw: true
			}
		)
	}

	// Only the listed chats with no cached page at all — the listing itself is already current.
	public async fetchMissingMessages() {
		const chats = chatsQueryGet() ?? []

		await Promise.all(
			chats
				.filter(
					chat =>
						!chatMessagesQueryGet({
							uuid: chat.uuid
						})
				)
				.map(chat =>
					chatMessagesQueryFetch({
						uuid: chat.uuid,
						chat
					})
				)
		)
	}

	public async getChatUploadsDirectory() {
		return await ensureDotFilenSubdirectory(DOT_FILEN_SUBDIRS.chatUploads)
	}

	// Uploads the given local assets into the chat-uploads directory, enables a public
	// link for each resulting file and returns the shareable link strings, in the order of the assets.
	// One asset's failure leaves the others alone and is returned beside their links; only what stops
	// the whole batch before any upload throws. Never surfaces UI — callers own the loading/error UX.
	public async uploadAssetsAndGenerateLinks(
		assets: {
			uri: string
			name: string
			lastModified?: number
			mimeType?: string
		}[]
	): Promise<GeneratedLinks> {
		const assetFiles = assets.map(asset => new FileSystem.File(asset.uri))
		let parent: AnyNormalDir

		// The picked files are this flow's to delete. Until the per-asset defers below own them, any
		// throw (quota refusal, a failed chat-uploads directory lookup) deletes the whole batch here.
		try {
			// Refused before any transfer row exists; the caller shows the message like any failed upload.
			const refusal = await uploadQuotaRefusal(assetFiles.map(assetFile => (assetFile.exists ? assetFile.size : 0)))

			if (refusal) {
				throw new Error(refusal)
			}

			parent = new AnyNormalDir.Dir(await this.getChatUploadsDirectory())
		} catch (e) {
			for (const assetFile of assetFiles) {
				if (assetFile.exists) {
					assetFile.delete()
				}
			}

			throw e
		}

		return collectLinks(
			await Promise.all(
				assets.map(asset =>
					run(async defer => {
						const assetFile = new FileSystem.File(asset.uri)

						defer(() => {
							if (assetFile.exists) {
								assetFile.delete()
							}
						})

						if (!assetFile.exists) {
							throw new Error("Asset file does not exist")
						}

						// A name the SDK refuses uploads encoded; the OS's junk is left out.
						const name = uploadNameOrOwn(asset.name)

						if (name === null) {
							return []
						}

						const assetNameParsed = FileSystem.Paths.parse(name)
						const uploadResult = await transfers.upload({
							localFileOrDir: assetFile,
							parent,
							name: `${assetNameParsed.name}.${Date.now()}${assetNameParsed.ext}`,
							modified: asset.lastModified,
							mime: asset.mimeType,
							thumbnailWidth: CHAT_VIDEO_FRAME_WIDTH
						})

						if (!uploadResult) {
							logger.warn("chats", "asset upload returned no result", { assetName: asset.name, assetUri: asset.uri })

							return []
						}

						const items = uploadResult.files.map(f => unwrappedFileIntoDriveItem(unwrapFileMeta(f)))

						const links = await Promise.all(
							items.map(async item => {
								// The uuid was minted by this upload, so no link can exist yet.
								const link = await drive.enablePublicLink({
									item,
									knownAbsent: true
								})

								if (link.type !== "file") {
									logger.warn("chats", "public link for uploaded asset is not file type", { linkType: link.type, assetName: asset.name })

									return null
								}

								return makeDriveItemPublicLink({
									item,
									linkUuid: link.link.linkUuid
								})
							})
						)

						return links.filter(link => link !== null)
					})
				)
			)
		)
	}

	// The public links of the given drive items, in their order; an item's failure leaves the others alone.
	public async generateDriveItemLinks(items: DriveItem[]): Promise<GeneratedLinks> {
		return collectLinks(
			await Promise.all(
				items.map(item =>
					run(async () => {
						const { link } = await drive.enablePublicLink({
							item
						})
						const url = makeDriveItemPublicLink({
							item,
							linkUuid: link.linkUuid
						})

						return url === null ? [] : [url]
					})
				)
			)
		)
	}
}

const chats = new Chats()

export default chats
