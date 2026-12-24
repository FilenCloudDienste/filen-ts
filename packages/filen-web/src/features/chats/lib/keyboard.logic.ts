import { messageCodeAround } from "@filen/shared"

// Pure targeting for the chats keyboard commands (keymap.ts), testable without rendering the list.

// The conversation `step` rows from the open one (1: below, -1: above), or null at either end. With no conversation
// open (or the open one filtered out), the first row going down and the last going up.
export function adjacentChatUuid(rows: readonly { uuid: string }[], currentUuid: string, step: 1 | -1): string | null {
	const index = rows.findIndex(row => row.uuid === currentUuid)

	if (index === -1) {
		return (step === 1 ? rows[0] : rows.at(-1))?.uuid ?? null
	}

	return rows[index + step]?.uuid ?? null
}

// The nearest conversation with unread messages in the `step` direction from the open one, never the open one itself
// and without wrapping. With no conversation open, the search starts past the matching end.
export function adjacentUnreadChatUuid<T extends { uuid: string }>(
	rows: readonly T[],
	currentUuid: string,
	step: 1 | -1,
	hasUnread: (row: T) => boolean
): string | null {
	const index = rows.findIndex(row => row.uuid === currentUuid)
	const start = index === -1 ? (step === 1 ? 0 : rows.length - 1) : index + step

	for (let i = start; i >= 0 && i < rows.length; i += step) {
		const row = rows[i]

		if (row !== undefined && hasUnread(row)) {
			return row.uuid
		}
	}

	return null
}

// Matches a message's keyboard focus target in the thread (messageRow.tsx: the message row, or a blocked sender's
// reveal button).
export const MESSAGE_FOCUS_SELECTOR = "[data-message-focus]"

// The open conversation's pane (messageThread.tsx): its header, thread and message field. Mod+F searches the
// conversation with focus in it and the conversation list anywhere else.
export function inChatPane(target: EventTarget | null): boolean {
	return target instanceof Element && target.closest("[data-chat-pane]") !== null
}

// The thread's message rows are bottom-up (index 0 is the newest), with time headers and the unread divider between
// them. The index of the next message row from `from` in `step` direction (1: older, -1: newer), or -1 past the end.
export function adjacentMessageIndex(rows: readonly { kind: string }[], from: number, step: 1 | -1): number {
	for (let i = from + step; i >= 0 && i < rows.length; i += step) {
		if (rows[i]?.kind === "message") {
			return i
		}
	}

	return -1
}

// The newest (or oldest loaded) message row's index, or -1 when the thread has none.
export function edgeMessageIndex(rows: readonly { kind: string }[], newest: boolean): number {
	return newest ? adjacentMessageIndex(rows, -1, 1) : adjacentMessageIndex(rows, rows.length, -1)
}

// What a conversation command acts on: the selection when there is one, else the open conversation.
export function chatCommandTargets<T>(selected: readonly T[], open: T | undefined): readonly T[] {
	if (selected.length > 0) {
		return selected
	}

	return open === undefined ? [] : [open]
}

// The text and caret after wrapping [start, end) in backticks: around a selection, or an empty pair with the caret
// between when nothing is selected. Inside inline code, a fence or an empty pair, the backticks come off instead. A
// space keeps new ones apart from a backtick next to the selection. Where inline code would not render, with a line
// break or a backtick in the selection, inside a word or after an unpaired backtick, the selection gets a fence, which
// holds no other fence.
export function wrapInlineCode(value: string, start: number, end: number): { value: string; selectionStart: number; selectionEnd: number } {
	const before = value.slice(0, start)
	const after = value.slice(end)
	const selected = value.slice(start, end)
	const around = messageCodeAround(value, start, end)

	if (around !== null) {
		const text = value.slice(around.start, around.end)
		// A fence made here has its backticks on lines of their own, whose line breaks come off with them.
		const edge = around.inline ? 1 : text.startsWith("```\n") && text.endsWith("\n```") ? 4 : 3
		const code = text.slice(edge, -edge)
		const codeEnd = around.start + code.length

		return {
			value: `${value.slice(0, around.start)}${code}${value.slice(around.end)}`,
			selectionStart: Math.min(Math.max(start - edge, around.start), codeEnd),
			selectionEnd: Math.min(Math.max(end - edge, around.start), codeEnd)
		}
	}

	if (start === end && /(?<!`)`$/.test(before) && /^`(?!`)/.test(after)) {
		return { value: `${before.slice(0, -1)}${after.slice(1)}`, selectionStart: start - 1, selectionEnd: end - 1 }
	}

	const lead = before.endsWith("`") ? " " : ""
	const trail = after.startsWith("`") ? " " : ""
	const inline = `${before}${lead}\`${selected}\`${trail}${after}`
	const spanStart = start + lead.length
	const spanEnd = spanStart + selected.length + 2
	const span = messageCodeAround(inline, spanStart, spanEnd)

	if (selected.length === 0 || (span?.inline === true && span.start === spanStart && span.end === spanEnd)) {
		return { value: inline, selectionStart: spanStart + 1, selectionEnd: spanEnd - 1 }
	}

	const code = selected.replace(/`{3,}/g, "")
	const selectionStart = spanStart + 4

	return {
		value: `${before}${lead}\`\`\`\n${code}\n\`\`\`${trail}${after}`,
		selectionStart,
		selectionEnd: selectionStart + code.length
	}
}

// The text and caret after inserting a line break over [start, end).
export function insertLineBreak(value: string, start: number, end: number): { value: string; caret: number } {
	return { value: `${value.slice(0, start)}\n${value.slice(end)}`, caret: start + 1 }
}
