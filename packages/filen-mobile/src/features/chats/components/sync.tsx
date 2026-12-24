import { useEffect } from "react"
import { run, mergeInflightQueuesByUnion, MAX_NON_RETRYABLE_REJECTIONS, resendDelay } from "@filen/shared"
import { onlineManager } from "@tanstack/react-query"
import chats from "@/features/chats/chats"
import { AppState } from "react-native"
import useChatsStore, { type InflightChatMessages } from "@/features/chats/store/useChats.store"
import sqlite from "@/lib/sqlite"
import { chatsQueryFetch, chatsQueryGet } from "@/features/chats/queries/useChats.query"
import { unwrapSdkError, isPermanentSdkRejection } from "@/lib/sdkErrors"
import logger from "@/lib/logger"
import { OutboxSync } from "@/lib/outboxSync"
import { type Chat } from "@/types"

// The queue holds the chat as it was when the message was written, which can be days ago.
function chatToSendWith(queued: Chat): Chat {
	const listed = chatsQueryGet()?.find(chat => chat.uuid === queued.uuid)

	return listed && !listed.undecryptable ? listed : queued
}

function isQueued(chatUuid: string, inflightId: string): boolean {
	return useChatsStore.getState().inflightMessages[chatUuid]?.messages.some(m => m.inflightId === inflightId) ?? false
}

export class Sync extends OutboxSync<InflightChatMessages> {
	// Chats whose last pass stopped at a message that stays queued. The messages behind it wait too, so one timer
	// for the whole outbox runs the pass again (scheduleResend).
	private readonly failedChats: Set<string> = new Set<string>()
	private resendTimer: ReturnType<typeof setTimeout> | null = null
	// The step of resendDelay the next resend waits; back to the first after any send lands.
	private resendStep = 0

	public constructor() {
		super({
			sqliteKvKey: "inflightChatMessages",
			logScope: "chats-sync"
		})
	}

	protected override async restoreFromDisk(): Promise<void> {
		const result = await run(() =>
			this.mutex.withPermit(async () => {
				const fromDisk = await sqlite.kvAsync.get<InflightChatMessages>(this.sqliteKvKey)

				if (!fromDisk || Object.keys(fromDisk).length === 0) {
					return false
				}

				// Capture the live pre-merge state so the best-effort prune below can only ever
				// drop chats that were seeded purely from THIS disk snapshot — a chat the user
				// created/messaged during restore must survive the prune.
				const liveBeforeMerge = useChatsStore.getState().inflightMessages

				// Hydrate the store FIRST, before any network call, via a functional MERGE (a new
				// object every update so zustand notifies subscribers; never mutate the disk snapshot
				// or the live state in place). This must work offline: the persisted queue has to
				// become visible and deliverable for the session even when the chats-list fetch below
				// throws (offline launch). Pruning is a best-effort refinement layered on top, never a
				// gate on hydration.
				useChatsStore.getState().setInflightMessages(prev => mergeInflightQueuesByUnion(prev, fromDisk))

				// Flushes wait for the merge only: a message sent while the prune below is on the network must reach
				// the disk now. Passes stay blocked by the mutex.
				this.resolveInit()

				// Best-effort prune of messages for chats that no longer exist. On a fetch failure
				// (e.g. offline) keep the unpruned queue rather than dropping everything. The prune
				// only applies to keys present in the disk snapshot AND absent from the live pre-merge
				// state: a chat that gained live messages before/during the restore is never pruned
				// here (chat removal is handled by purgeChatInflightState on the removal paths).
				try {
					const chatsList = await chatsQueryFetch()
					const existingChatUuids = new Set(chatsList.map(chat => chat.uuid))

					useChatsStore.getState().setInflightMessages(prev => {
						const updated = {
							...prev
						}

						for (const chatUuid of Object.keys(fromDisk)) {
							if (existingChatUuids.has(chatUuid) || liveBeforeMerge[chatUuid]) {
								continue
							}

							delete updated[chatUuid]
						}

						return updated
					})
				} catch (e) {
					logger.error("chats-sync", "failed to prune restored inflight queue", { error: e })
				}

				return true
			})
		)

		if (!result.success) {
			logger.error("chats-sync", "restoreFromDisk failed", { error: result.error })
		}

		// Nothing on disk, or it could not be read.
		this.resolveInit()

		// Kick sync() when disk had content AND the store still holds pending work — driven by
		// the STORE (the source of truth for pending work, including anything merged or sent
		// mid-restore), never the raw disk snapshot. sync() itself gates on isOnline(), so
		// calling it offline is a safe no-op.
		if (result.data && Object.keys(useChatsStore.getState().inflightMessages).length > 0) {
			this.sync()
		}
	}

	protected override withRestored(value: InflightChatMessages): InflightChatMessages {
		return mergeInflightQueuesByUnion(value, useChatsStore.getState().inflightMessages)
	}

	// Chats whose queue drained are not persisted.
	protected override toPersisted(inflightChatMessages: InflightChatMessages): InflightChatMessages {
		return Object.fromEntries(Object.entries(inflightChatMessages).filter(([_, { messages }]) => messages.length > 0))
	}

	public override cancel(): void {
		super.cancel()
		this.failedChats.clear()
		this.resendStep = 0
		this.pauseResend()
	}

	// No resend pending: in the background, offline, or on the way out. What resumes it (foreground,
	// reconnect) runs a pass, which schedules again.
	public pauseResend(): void {
		if (this.resendTimer !== null) {
			clearTimeout(this.resendTimer)
			this.resendTimer = null
		}
	}

	// After a pass: only while a chat is stopped, the app is in front and online.
	private scheduleResend(): void {
		this.pauseResend()

		const queued = useChatsStore.getState().inflightMessages

		// A stopped chat whose queue went since (message removed, chat left) needs nothing more.
		for (const chatUuid of this.failedChats) {
			if ((queued[chatUuid]?.messages ?? []).length === 0) {
				this.failedChats.delete(chatUuid)
			}
		}

		if (this.failedChats.size === 0) {
			this.resendStep = 0

			return
		}

		if (AppState.currentState !== "active" || !onlineManager.isOnline()) {
			return
		}

		this.resendTimer = setTimeout(() => {
			this.resendTimer = null

			// Backgrounded or offline meanwhile (Android keeps JS timers running): the foreground or reconnect
			// sends again.
			if (AppState.currentState !== "active" || !onlineManager.isOnline()) {
				return
			}

			this.resendStep++
			this.syncNow()
		}, resendDelay(this.resendStep))
	}

	private sync(): Promise<void> {
		return this.runPass(async signal => {
			const inflightMessages = useChatsStore.getState().inflightMessages

			if (Object.keys(inflightMessages).length === 0) {
				return null
			}

			const results = await Promise.allSettled(
				Object.entries(inflightMessages).map(async ([chatUuid, { chat, messages }]) => {
					if (messages.length === 0) {
						return
					}

					// This pass decides afresh whether the chat stops at a message that stays queued.
					this.failedChats.delete(chatUuid)

					// Oldest first, one by one: the server orders messages by when it accepts them.
					const sorted = [...messages].sort((a, b) => Number(a.sentTimestamp) - Number(b.sentTimestamp))
					let lastCommitted: Chat | null = null

					for (const message of sorted) {
						if (signal.aborted) {
							return
						}

						if (!message.inner.message) {
							continue
						}

						// Removed while the ones before it were sent.
						if (!isQueued(chatUuid, message.inflightId)) {
							continue
						}

						try {
							const committed = await chats.sendMessage({
								chat: chatToSendWith(chat),
								message: message.inner.message,
								replyTo: message.replyTo,
								inflightId: message.inflightId,
								signal
							})

							lastCommitted = committed.chat

							useChatsStore.getState().clearInflightError(message.inflightId)
						} catch (e) {
							if (signal.aborted) {
								return
							}

							// Removed while it was being sent: an error entry would bring its bubble back.
							if (!isQueued(chatUuid, message.inflightId)) {
								continue
							}

							const error = e instanceof Error ? e : (unwrapSdkError(e) ?? new Error(String(e)))

							// Classify the rejection exactly like the notes sync
							// (via the shared sdkRetryPolicy classifiers). Network-class errors,
							// re-auth-recoverable `Unauthenticated` errors, a server fault or rate limit
							// (told by the server's code) and non-SDK errors (e.g. abort) are
							// KEEP-for-retry and never advance the drop bound. Any OTHER SDK error
							// increments the per-message consecutive-rejection counter.
							const permanent = isPermanentSdkRejection(e)
							const previousRejections =
								useChatsStore.getState().inflightErrors[message.inflightId]?.permanentRejections ?? 0
							const permanentRejections = permanent ? previousRejections + 1 : previousRejections

							useChatsStore.getState().setInflightErrors(prev => ({
								...prev,
								[message.inflightId]: {
									error,
									permanentRejections,
									message
								}
							}))

							if (permanentRejections >= MAX_NON_RETRYABLE_REJECTIONS) {
								// Drop the doomed message from the send queue so it is never
								// retried again. The error entry above stays (with the message
								// snapshot) so the failed bubble remains visible and actionable
								// (retry/remove) in the chat.
								logger.error("chats-sync", "dropping inflight message after max permanent rejections", { inflightId: message.inflightId, chatUuid, permanentRejections, error: e })

								useChatsStore.getState().dequeueInflightMessage(chatUuid, message.inflightId)

								await this.flushToDisk(useChatsStore.getState().inflightMessages)

								continue
							}

							// Stays queued, so the chat stops here: a later message sent now would land before it for
							// good. The resend timer runs the pass again, this message first.
							this.failedChats.add(chatUuid)

							break
						}

						useChatsStore.getState().dequeueInflightMessage(chatUuid, message.inflightId)

						// A send landed: the next failure waits the shortest time again.
						this.resendStep = 0

						// Off disk now, not at the end of the pass (which the slowest chat holds open): a restart
						// sends again whatever is still listed there, and the server cannot tell it is a repeat.
						// Never after an abort: logout wipes the disk copy next.
						if (!signal.aborted) {
							await this.flushToDisk(useChatsStore.getState().inflightMessages)
						}
					}

					// Once per chat, best-effort: outside the send's try, so a failure can never read as a failed send.
					if (lastCommitted && !signal.aborted) {
						chats.markAsRead({ chat: lastCommitted, signal }).catch(() => {})
					}
				})
			)

			for (const r of results) {
				if (r.status === "rejected") {
					logger.error("chats-sync", "sync pass failed for a chat", { reason: r.reason })
				}
			}

			return useChatsStore.getState().inflightMessages
		}, () => this.scheduleResend())
	}

	public syncNow(): void {
		this.sync().catch(e => logger.error("chats-sync", "syncNow threw unexpectedly", { error: e }))
	}
}

export const sync = new Sync()

export const SyncHost = () => {
	useEffect(() => {
		sync.start()

		const appStateListener = AppState.addEventListener("change", nextAppState => {
			if (nextAppState === "background" || nextAppState === "active") {
				// No resend waits out the background; the pass on return schedules one again.
				if (nextAppState === "background") {
					sync.pauseResend()
				}

				sync.syncNow()

				return
			}
		})

		const unsubscribeOnline = onlineManager.subscribe(isOnline => {
			if (!isOnline) {
				sync.pauseResend()
			}
		})

		return () => {
			appStateListener.remove()
			unsubscribeOnline()
			sync.pauseResend()
		}
	}, [])

	return null
}

export default SyncHost
