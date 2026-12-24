import type { PagedEditor } from "@filen/office/core/docx/paged"
import { isImeKeydown } from "@filen/shared/keymap"
import { keyForEditor } from "@/lib/keymap/dialogGuard"

// The text of every open comment field, by field: a field closes with its text when its balloon collapses, moves
// behind "+N more" or its page leaves the view, and opens again from here. An entry, even an empty one, is a field
// the user has open. Read when a field is drawn first; a change tells nobody, so typing draws only its field.
export type ReviewDrafts = Map<string, string>

const REPLY = "reply:"
const EDIT = "edit:"

export function replyDraft(thread: string): string {
	return `${REPLY}${thread}`
}

export function editDraft(comment: string): string {
	return `${EDIT}${comment}`
}

// A new comment's, by the input request it is composed for.
export function composeDraft(nonce: number): string {
	return `new:${String(nonce)}`
}

// Whether the field of `key` holds anything worth keeping.
export function draftWritten(drafts: ReviewDrafts, key: string): boolean {
	return (drafts.get(key) ?? "").trim() !== ""
}

const NEW_COMMENT_ATTRIBUTE = "data-docx-new-comment"

// Spread onto the popover a new comment is composed in.
export const NEW_COMMENT_PROPS = { [NEW_COMMENT_ATTRIBUTE]: "" } as const

// An Escape pressed in the layer of the editor at `root` that nothing took goes back to the field of a new comment
// written in the popover: the preview would close on it, and the text be lost. Pressed again there, it drops the
// comment. True when it was taken.
export function onCommentEscape(event: KeyboardEvent, root: Element): boolean {
	if (
		event.key !== "Escape" ||
		event.defaultPrevented ||
		isImeKeydown(event) ||
		!keyForEditor(root, event.target) ||
		// A menu or list just opened from it answers its own Escape.
		(event.target instanceof Element && event.target.getAttribute("aria-expanded") === "true")
	) {
		return false
	}

	const field = document.querySelector<HTMLTextAreaElement>(`[${NEW_COMMENT_ATTRIBUTE}] textarea`)

	if (field === null || field.value.trim() === "") {
		return false
	}

	event.preventDefault()
	field.focus()

	return true
}

const DRAFTS = new WeakMap<PagedEditor, ReviewDrafts>()

// The drafts of an editor (one map per editor, kept as long as it is).
export function reviewDrafts(editor: PagedEditor): ReviewDrafts {
	let drafts = DRAFTS.get(editor)

	if (drafts === undefined) {
		drafts = new Map()
		DRAFTS.set(editor, drafts)
	}

	return drafts
}

// Drops the replies to and edits of comments that are gone.
export function dropOrphanedDrafts(drafts: ReviewDrafts, exists: (comment: string) => boolean): void {
	for (const key of drafts.keys()) {
		const prefix = [REPLY, EDIT].find(candidate => key.startsWith(candidate))

		if (prefix !== undefined && !exists(key.slice(prefix.length))) {
			drafts.delete(key)
		}
	}
}
