import type { ChatMessage } from "@filen/sdk-rs"
import { appendAttachmentUrl, NEW_MODE, type ChatComposerMode } from "@/features/chats/lib/composer.logic"
import { useChatComposerStore } from "@/features/chats/store/useChatComposer"

// Loading a message into the composer for editing replaces the draft, so whatever was typed before (and a
// pending reply quote) is held here per chat until the edit ends, then put back. Every edit entry point
// (message menu, hover bar, ArrowUp) and exit (save, cancel) goes through these two
// helpers. The disk mirror skips edit mode, so the restored draft is re-persisted by the composer's
// mirror effect instead of being deleted with the edit body.
const preEditEntries = new Map<string, { draft: string; mode: ChatComposerMode }>()

// The mode each chat's open edit began with, which identifies that edit: a later edit of the same message has another
// one, while a save that keeps the edit open (settleMessageEdit) replaces only the store's mode.
const openEdits = new Map<string, ChatComposerMode>()

export function beginMessageEdit(chatUuid: string, message: ChatMessage): void {
	const store = useChatComposerStore.getState()
	const current = store.entries[chatUuid]

	// Switching from one edit target to another keeps what was stashed before the first edit.
	if (current?.mode.kind !== "edit") {
		preEditEntries.set(chatUuid, { draft: current?.draft ?? "", mode: current?.mode ?? NEW_MODE })
	}

	const mode: ChatComposerMode = { kind: "edit", message }

	openEdits.set(chatUuid, mode)
	store.beginEdit(chatUuid, mode, message.message ?? "")
}

// The edit the chat's composer is in, as an identity to compare; undefined when it isn't editing.
export function openMessageEdit(chatUuid: string): ChatComposerMode | undefined {
	return useChatComposerStore.getState().entries[chatUuid]?.mode.kind === "edit" ? openEdits.get(chatUuid) : undefined
}

// No-op when the composer isn't editing.
export function endMessageEdit(chatUuid: string): void {
	const store = useChatComposerStore.getState()

	if (store.entries[chatUuid]?.mode.kind !== "edit") {
		return
	}

	const previous = preEditEntries.get(chatUuid)

	preEditEntries.delete(chatUuid)
	openEdits.delete(chatUuid)
	store.reset(chatUuid)

	if (previous === undefined) {
		return
	}

	if (previous.draft.length > 0) {
		store.setDraft(chatUuid, previous.draft)
	}

	if (previous.mode.kind !== "new") {
		store.setMode(chatUuid, previous.mode)
	}
}

// A save of `mode`'s message landed as `saved`. Ends the edit when the field still holds the `submitted` draft. Text
// changed meanwhile stays, and so does an edit of the same message opened since, both now based on the saved text:
// editMessage skips a text equal to its base. No-op when the composer isn't editing that message any more.
export function settleMessageEdit(
	chatUuid: string,
	mode: Extract<ChatComposerMode, { kind: "edit" }>,
	submitted: string,
	saved: string
): void {
	const store = useChatComposerStore.getState()
	const entry = store.entries[chatUuid]

	if (entry?.mode.kind !== "edit" || entry.mode.message.uuid !== mode.message.uuid) {
		return
	}

	if (entry.mode === mode && entry.draft === submitted) {
		endMessageEdit(chatUuid)

		return
	}

	store.setMode(chatUuid, { kind: "edit", message: { ...entry.mode.message, message: saved } })
}

// Appends an attachment's url to the draft put aside for the open edit when the attachment was started outside that edit
// (`startedIn`: openMessageEdit at its start), since it belongs to the message being written, not to the edited one.
// Returns the put-aside draft, or null when the url belongs in the live draft.
export function appendToPreEditDraft(chatUuid: string, url: string, startedIn: ChatComposerMode | undefined): string | null {
	const open = openMessageEdit(chatUuid)
	const previous = preEditEntries.get(chatUuid)

	if (open === undefined || open === startedIn || previous === undefined) {
		return null
	}

	const draft = appendAttachmentUrl(previous.draft, url)

	preEditEntries.set(chatUuid, { ...previous, draft })

	return draft
}
