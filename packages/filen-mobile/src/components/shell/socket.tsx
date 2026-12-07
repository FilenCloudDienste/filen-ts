import auth, { useSdkClients } from "@/lib/auth"
import {
	type JsClientInterface,
	SocketEvent_Tags,
	ListenerHandle,
	GeneralEvent_Tags,
	ChatEvent_Tags,
	type SocketEvent
} from "@filen/sdk-rs"
import { useEffect, useRef, useCallback } from "react"
import { runEffect, run, Semaphore } from "@filen/shared"
import useChatsStore from "@/features/chats/store/useChats.store"
import useSocketStore, { type State as SocketState } from "@/stores/useSocket.store"
import alerts from "@/lib/alerts"
import { AppState, type AppStateStatus } from "react-native"
import useEffectOnce from "@/hooks/useEffectOnce"
import chats from "@/features/chats/chats"
import { handleNoteEvent } from "@/features/notes/socketHandlers"
import { handleChatEvent, chatTypingTimeoutsRef } from "@/features/chats/socketHandlers"
import { handleDriveEvent, handleDriveMalformedEvent } from "@/features/drive/socketHandlers"
import { handleContactEvent } from "@/features/contacts/socketHandlers"
import logger from "@/lib/logger"
import { noteSocketDataEvent } from "@/queries/socketSession"
import events from "@/lib/events"
import connectionTrust from "@/lib/connectionTrust"

type ConnectionTag =
	| SocketEvent_Tags.Reconnecting
	| SocketEvent_Tags.AuthSuccess
	| SocketEvent_Tags.AuthFailed
	| SocketEvent_Tags.Unsubscribed

/**
 * Pure mapping from a connection-lifecycle socket event tag to the corresponding
 * UI socket state. Exported so that tests can exercise the real production mapping.
 */
export function socketEventTagToState(tag: ConnectionTag): SocketState {
	return tag === SocketEvent_Tags.Reconnecting
		? "reconnecting"
		: tag === SocketEvent_Tags.AuthSuccess
			? "connected"
			: "disconnected"
}

// A change to data some query holds: not a typing indicator or a connection-state change. A drive event the
// SDK couldn't read is still a change.
export function isSocketDataEvent(event: SocketEvent): boolean {
	switch (event.tag) {
		case SocketEvent_Tags.Drive:
		case SocketEvent_Tags.DriveMalformed:
		case SocketEvent_Tags.Note:
		case SocketEvent_Tags.Contact: {
			return true
		}

		case SocketEvent_Tags.Chat: {
			return event.inner[0].inner.tag !== ChatEvent_Tags.Typing
		}

		default: {
			return false
		}
	}
}

// After a "valid" probe, the same change's second event (old key + new key) needs no probe of its own.
const PASSWORD_CHANGED_VALID_REUSE_MS = 10_000

let passwordChangedCheck: Promise<void> | null = null
let passwordChangedValidAt = 0

async function checkSessionAfterPasswordChanged(): Promise<void> {
	const outcome = await auth.probeSession()

	if (outcome === "valid") {
		passwordChangedValidAt = Date.now()

		logger.info("socket", "PasswordChanged: session still valid")

		return
	}

	if (outcome === "unknown") {
		// Offline or timed out: the next request's Unauthenticated (the query cache) signs out if revoked.
		logger.warn("socket", "PasswordChanged: session check inconclusive, staying signed in")

		return
	}

	// A change in this app may have started while the probe was out.
	if (auth.isOwnPasswordChangeRecent()) {
		logger.info("socket", "PasswordChanged: own password change in progress, ignored")

		return
	}

	logger.warn("socket", "PasswordChanged: session revoked by a password change elsewhere, signing out")

	await auth.logout()
}

// The server revokes the old key and tells both keys before the changing device gets the new one, so an
// event is no proof this session ended: an own change is ignored, anything else is checked once.
export function onPasswordChanged(): Promise<void> {
	if (auth.isOwnPasswordChangeRecent()) {
		logger.info("socket", "PasswordChanged: own password change, ignored")

		return Promise.resolve()
	}

	if (passwordChangedCheck) {
		return passwordChangedCheck
	}

	if (Date.now() - passwordChangedValidAt < PASSWORD_CHANGED_VALID_REUSE_MS) {
		return Promise.resolve()
	}

	passwordChangedCheck = checkSessionAfterPasswordChanged().finally(() => {
		passwordChangedCheck = null
	})

	return passwordChangedCheck
}

async function onEvent(event: SocketEvent) {
	if (isSocketDataEvent(event)) {
		noteSocketDataEvent()
	}

	try {
		switch (event.tag) {
			case SocketEvent_Tags.Reconnecting:
			case SocketEvent_Tags.AuthSuccess:
			case SocketEvent_Tags.AuthFailed:
			case SocketEvent_Tags.Unsubscribed: {
				for (const timeout of Object.values(chatTypingTimeoutsRef)) {
					clearTimeout(timeout)
				}

				useChatsStore.getState().setTyping({})

				useSocketStore.getState().setState(socketEventTagToState(event.tag))

				logger.info("socket", "connection state changed", { tag: event.tag })

				if (event.tag === SocketEvent_Tags.AuthSuccess) {
					// An authenticated socket is a verified TLS round trip to Filen.
					connectionTrust.clear()

					// Refetch chats and messages to ensure we have the latest data after reconnect + to update unread counts
					chats.refetchChatsAndMessages().catch(e => logger.error("socket", "chats refetch after reconnect failed", { error: e }))
				}

				break
			}

			case SocketEvent_Tags.General: {
				const [eventInner] = event.inner

				switch (eventInner.inner.tag) {
					case GeneralEvent_Tags.PasswordChanged: {
						onPasswordChanged().catch(e => logger.error("socket", "PasswordChanged session check failed", { error: e }))

						break
					}

					case GeneralEvent_Tags.NewEvent: {
						// Noop

						break
					}

					default: {
						logger.error("socket", "Unhandled general event", { tag: (eventInner as { inner?: { tag?: string } }).inner?.tag })

						throw new Error("Unhandled general event")
					}
				}

				break
			}

			case SocketEvent_Tags.Drive: {
				await handleDriveEvent({ event })

				break
			}

			case SocketEvent_Tags.Chat: {
				await handleChatEvent({ event })

				break
			}

			case SocketEvent_Tags.Note: {
				await handleNoteEvent({ event })

				break
			}

			case SocketEvent_Tags.Contact: {
				await handleContactEvent({ event })

				break
			}

			// SDK 0.4.35: a drive event arrived whose kind is unknown or whose payload could not
			// be parsed/decrypted — it carries only the drive message id, for apps that track
			// their own event counters (we don't; the SDK advances its own). Nothing to apply,
			// and it must NOT fall into the default's throw + user-facing error toast.
			case SocketEvent_Tags.DriveMalformed: {
				logger.warn("socket", "malformed drive event skipped", { driveMessageId: event.inner[0].driveMessageId })

				handleDriveMalformedEvent()

				break
			}

			// Lock announcements: the SDK applies them to the client's own lock leases, and the app keeps no
			// lock state of its own. Every client of the account receives them, so they must not reach the
			// default's throw + error toast.
			case SocketEvent_Tags.Lock: {
				break
			}

			default: {
				logger.error("socket", "Unhandled socket event", { tag: (event as { tag?: string }).tag })

				throw new Error("Unhandled event")
			}
		}
	} catch (e) {
		logger.error("socket", "onEvent failed", { eventTag: event.tag, error: e })
		alerts.error(e)
	}
}

const mutex = new Semaphore(1)

const InnerSocket = ({ sdkClient }: { sdkClient: JsClientInterface }) => {
	const socketListenerHandleRef = useRef<ListenerHandle | null>(null)
	// Set by the "logout" event: this unmounts only after the logout's wipe, and events already queued for
	// JS still arrive after the listener is destroyed. Its session gets no event and no listener after it.
	const sessionEndedRef = useRef(false)

	const onAppStateChange = useCallback(
		async (nextAppState: AppStateStatus) => {
			if (nextAppState !== "active" && nextAppState !== "background") {
				return
			}

			const result = await run(() =>
				mutex.withPermit(async () => {
					switch (nextAppState) {
						case "active": {
							if (!socketListenerHandleRef.current && !sessionEndedRef.current) {
								socketListenerHandleRef.current = (await sdkClient.addEventListener(
									{
										onEvent: event => {
											if (sessionEndedRef.current) {
												return
											}

											onEvent(event).catch(e =>
												logger.error("socket", "onEvent threw outside try/catch", { error: e })
											)
										}
									},
									undefined
								)) as ListenerHandle

								// Seed initial state from SDK once on listener registration;
								// ongoing state is driven purely by SocketEvent_Tags events.
								if (sdkClient.isSocketConnected()) {
									useSocketStore.getState().setState("connected")
								}
							}

							break
						}

						case "background": {
							if (socketListenerHandleRef.current) {
								socketListenerHandleRef.current.uniffiDestroy()

								socketListenerHandleRef.current = null

								useSocketStore.getState().setState("disconnected")
							}

							break
						}
					}
				})
			)

			if (!result.success) {
				logger.error("socket", "appState transition failed", { nextAppState, error: result.error })
				alerts.error(result.error)

				return
			}
		},
		[sdkClient]
	)

	useEffect(() => {
		const { cleanup } = runEffect(defer => {
			const appStateSubscription = AppState.addEventListener("change", onAppStateChange)

			defer(() => {
				appStateSubscription.remove()
			})

			// Goes through the mutexed "background" transition (mirrors http.tsx's unmount teardown): if the
			// logout or an unmount lands while an "active" transition is mid-flight — holding the mutex,
			// awaiting sdkClient.addEventListener — a synchronous check here would see a null ref, skip, and
			// then the resumed handler would assign the ref and leave that ListenerHandle undestroyed with
			// onEvent live during the logout wipe. Serializing makes the in-flight registration complete
			// first, so this reliably destroys it.
			const destroyListener = () => {
				onAppStateChange("background").catch(e => logger.error("socket", "socket listener teardown failed", { error: e }))
			}

			const logoutSubscription = events.subscribe("logout", () => {
				sessionEndedRef.current = true

				destroyListener()
			})

			defer(() => {
				logoutSubscription.remove()
			})

			defer(() => {
				destroyListener()
			})
		})

		return () => {
			cleanup()
		}
	}, [onAppStateChange])

	useEffectOnce(() => {
		// Mount ≠ foreground: an iOS cold background launch (BGProcessingTask) mounts the
		// tree with AppState "background" — connecting the socket there would burn the
		// background run's budget on event traffic. When mount happens before "active"
		// (cold launch pre-becomeActive, or a background launch), the AppState listener
		// registered above handles the real transition instead.
		if (AppState.currentState === "active") {
			onAppStateChange("active").catch(e => logger.error("socket", "initial socket connect failed", { error: e }))
		}
	})

	return null
}

const Socket = () => {
	const { authedSdkClient } = useSdkClients()

	if (!authedSdkClient) {
		return null
	}

	return <InnerSocket sdkClient={authedSdkClient} />
}

export default Socket
