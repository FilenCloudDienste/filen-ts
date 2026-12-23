import { AppState } from "react-native"
import { isUnlockedForeground } from "@/lib/unlockedForeground"
import { chatsQueryGet } from "@/features/chats/queries/useChats.query"
import chats from "@/features/chats/chats"
import events from "@/lib/events"
import logger from "@/lib/logger"

// A message that arrives in the chat on screen moves the cached lastFocus at once; the server learns it once per
// burst, this long after the burst's last message, or as soon as the chat is left or the app goes to the
// background. Unwritten, the next list read brings the older lastFocus back, here and on every other device.
export const READ_POSITION_WRITE_DELAY_MS = 2500

const pendingWrites = new Map<string, ReturnType<typeof setTimeout>>()

let focusedChatUuid: string | null = null

function flushReadPositionWrite(chatUuid: string): void {
	if (cancelReadPositionWrite(chatUuid)) {
		writeReadPosition(chatUuid)
	}
}

function writeReadPosition(chatUuid: string): void {
	const chat = chatsQueryGet()?.find(c => c.uuid === chatUuid)

	if (!chat) {
		return
	}

	chats.updateLastFocusTimesNow({ chats: [chat] }).catch(e => logger.warn("chats", "writing the read position failed", { chatUuid, error: e }))
}

// While the chat's screen has navigation focus (not merely mounted: another screen may cover it).
export function watchChat(chatUuid: string): () => void {
	focusedChatUuid = chatUuid

	const appStateSubscription = AppState.addEventListener("change", nextAppState => {
		// Timers stop with the app.
		if (nextAppState === "background") {
			flushReadPositionWrite(chatUuid)
		}
	})

	return () => {
		appStateSubscription.remove()

		if (focusedChatUuid === chatUuid) {
			focusedChatUuid = null
		}

		flushReadPositionWrite(chatUuid)
	}
}

// Whether the user has the chat in front of them: its screen focused, the app in front and unlocked.
export function isChatWatched(chatUuid: string): boolean {
	return focusedChatUuid === chatUuid && isUnlockedForeground()
}

export function scheduleReadPositionWrite(chatUuid: string): void {
	clearTimeout(pendingWrites.get(chatUuid))

	pendingWrites.set(
		chatUuid,
		setTimeout(() => flushReadPositionWrite(chatUuid), READ_POSITION_WRITE_DELAY_MS)
	)
}

// Returns whether a write was pending.
export function cancelReadPositionWrite(chatUuid: string): boolean {
	clearTimeout(pendingWrites.get(chatUuid))

	return pendingWrites.delete(chatUuid)
}

// A write still pending belongs to the session that ends.
events.subscribe("logout", () => {
	for (const chatUuid of [...pendingWrites.keys()]) {
		cancelReadPositionWrite(chatUuid)
	}
})
