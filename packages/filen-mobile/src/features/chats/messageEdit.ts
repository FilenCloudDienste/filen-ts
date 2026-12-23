import { run } from "@filen/shared"
import cache from "@/lib/cache"
import logger from "@/lib/logger"
import { setSecureStoreValue, settledSecureStoreValue } from "@/lib/secureStore"
import { chatInputValueKey, chatReplyToKey, chatEditMessageKey, chatPreEditDraftKey } from "@/features/chats/chatDrafts"
import useChatsStore, { type ChatMessageWithInflightId } from "@/features/chats/store/useChats.store"

// An edit takes over the chat's input, so the unsent draft and reply target wait here until it ends. On disk like
// the edit itself, which an app restart does not end either.
type PreEditDraft = {
	draft: string
	replyTo: ChatMessageWithInflightId | null
}

// Read when needed instead of subscribed: every message row can start an edit or a reply.
function readCached<T>(key: string): T | null {
	return (cache.secureStore.get(key) as T | null | undefined) ?? null
}

export function setInputCaret(position: number): void {
	useChatsStore.getState().setInputSelection({
		start: position,
		end: position
	})
}

function putBack(chatUuid: string, { draft, replyTo }: PreEditDraft): void {
	setSecureStoreValue<string>(chatInputValueKey(chatUuid), draft)

	if (replyTo) {
		setSecureStoreValue<ChatMessageWithInflightId | null>(chatReplyToKey(chatUuid), replyTo)
	}

	setSecureStoreValue<PreEditDraft | null>(chatPreEditDraftKey(chatUuid), null)
}

export function beginMessageEdit(chatUuid: string, message: ChatMessageWithInflightId): void {
	// From one edit straight to another: what the first one stashed stays.
	if (!readCached(chatEditMessageKey(chatUuid))) {
		const draft = readCached<string>(chatInputValueKey(chatUuid)) ?? ""
		const replyTo = readCached<ChatMessageWithInflightId>(chatReplyToKey(chatUuid))
		const waiting = readCached<PreEditDraft>(chatPreEditDraftKey(chatUuid))
		// An emptied field may still wait for the draft of the edit before.
		const stash = draft.length === 0 && waiting ? { ...waiting, replyTo: replyTo ?? waiting.replyTo } : { draft, replyTo }

		if (stash.draft.length > 0 || stash.replyTo) {
			setSecureStoreValue<PreEditDraft | null>(chatPreEditDraftKey(chatUuid), stash)
		}

		if (replyTo) {
			setSecureStoreValue<ChatMessageWithInflightId | null>(chatReplyToKey(chatUuid), null)
		}
	}

	setSecureStoreValue<ChatMessageWithInflightId | null>(chatEditMessageKey(chatUuid), message)
	setSecureStoreValue<string>(chatInputValueKey(chatUuid), message.inner.message ?? "")
	setInputCaret(0)
}

// Saved, cancelled or given up for a reply: the edited text goes, what was there before it comes back.
export function endMessageEdit(chatUuid: string): void {
	const stash = readCached<PreEditDraft>(chatPreEditDraftKey(chatUuid))

	setSecureStoreValue<ChatMessageWithInflightId | null>(chatEditMessageKey(chatUuid), null)

	if (stash) {
		putBack(chatUuid, stash)
	} else {
		setSecureStoreValue<string>(chatInputValueKey(chatUuid), "")
	}

	setInputCaret(stash?.draft.length ?? 0)
}

// The loader over a save blocks touches but not the keyboard: text that changed meanwhile stays, and so does the edit
// unless the field was emptied.
export async function endSavedMessageEdit(chatUuid: string, savedText: string): Promise<void> {
	const current = await run(() => settledSecureStoreValue<string>(chatInputValueKey(chatUuid)))

	if (!current.success) {
		logger.error("chats", "endSavedMessageEdit failed", { error: current.error })

		return
	}

	if ((current.data ?? "").trim() === savedText) {
		endMessageEdit(chatUuid)
	}
}

export function beginReply(chatUuid: string, message: ChatMessageWithInflightId): void {
	// The loaded text of an edit is no draft to reply with, and sending would still save the edit.
	if (readCached(chatEditMessageKey(chatUuid))) {
		endMessageEdit(chatUuid)
	}

	setSecureStoreValue<ChatMessageWithInflightId | null>(chatReplyToKey(chatUuid), message)
}

// Emptying the field cancels an edit, but its stash only comes back here, once the user is done with the field: a held
// backspace would delete it. Returns the restored draft, or null when there was nothing to restore or the field is in use.
export async function restorePreEditDraft(chatUuid: string): Promise<string | null> {
	const stash = readCached<PreEditDraft>(chatPreEditDraftKey(chatUuid))

	if (!stash) {
		return null
	}

	// Behind the writes of the last keystrokes.
	const current = await run(() =>
		Promise.all([
			settledSecureStoreValue<ChatMessageWithInflightId>(chatEditMessageKey(chatUuid)),
			settledSecureStoreValue<string>(chatInputValueKey(chatUuid)),
			settledSecureStoreValue<ChatMessageWithInflightId>(chatReplyToKey(chatUuid))
		])
	)

	if (!current.success) {
		logger.error("chats", "restorePreEditDraft failed", { error: current.error })

		return null
	}

	const [editMessage, inputValue, replyTo] = current.data

	if (editMessage || inputValue) {
		return null
	}

	putBack(chatUuid, {
		draft: stash.draft,
		// A reply started since the edit ended is the newer one.
		replyTo: replyTo ? null : stash.replyTo
	})

	return stash.draft
}
