import { boolArg, choiceArg, field, idArg, type DocxCommandInfo, type DocxCommandParser } from "./base"

// Tracked changes: recording, accepting and rejecting, and how they show.

// As DocxMarkupMode (Word's Review > Display for Review).
export const DOCX_MARKUP_VIEWS = ["all", "simple", "none", "original"] as const

export type DocxMarkupView = (typeof DOCX_MARKUP_VIEWS)[number]

export type ReviewCommand =
	// Without `on`: toggles.
	| { readonly type: "review.track"; readonly on?: boolean }
	// Without `id`: the change at the selection. `next`: then selects the next change (Word's "Accept and Move
	// to Next"); without it the selection stays (Word's "Accept This Change").
	| { readonly type: "review.accept"; readonly id?: string; readonly next?: boolean }
	| { readonly type: "review.reject"; readonly id?: string; readonly next?: boolean }
	| { readonly type: "review.acceptAll" }
	| { readonly type: "review.rejectAll" }
	| { readonly type: "review.next" }
	| { readonly type: "review.prev" }
	| { readonly type: "view.markup"; readonly mode: DocxMarkupView }
	// Compare Documents: the body becomes the revised version's paragraphs (compareParagraphs reads them from a
	// file), every difference a tracked change of the author's.
	| { readonly type: "review.compare"; readonly paragraphs: readonly string[] }

const document = { scope: "document", group: "review", context: "revision" } as const

export const REVIEW_COMMANDS: readonly DocxCommandInfo<ReviewCommand["type"]>[] = [
	// Word's Ctrl+Shift+E (Cmd+Shift+E): the host toggles from the review state, asking for the author to turn it on.
	{
		type: "review.track",
		labelKey: "docx.review.track",
		icon: "track-changes",
		shortcut: "mod+shift+e",
		hostShortcut: true,
		write: true,
		author: true,
		...document
	},
	{ type: "review.accept", labelKey: "docx.review.accept", icon: "accept", write: true, ...document },
	{ type: "review.reject", labelKey: "docx.review.reject", icon: "reject", write: true, ...document },
	{ type: "review.acceptAll", labelKey: "docx.review.acceptAll", icon: "accept-all", write: true, ...document },
	{ type: "review.rejectAll", labelKey: "docx.review.rejectAll", icon: "reject-all", write: true, ...document },
	{ type: "review.next", labelKey: "docx.review.next", icon: "change-next", write: false, ...document },
	{ type: "review.prev", labelKey: "docx.review.prev", icon: "change-prev", write: false, ...document },
	{
		type: "review.compare",
		labelKey: "docx.review.compare",
		icon: "compare",
		write: true,
		author: true,
		input: "choice",
		...document
	},
	// How the document shows changes, switched in place: nothing in the file changes.
	{ type: "view.markup", labelKey: "docx.view.markup", icon: "markup", write: false, scope: "document", group: "review", input: "choice" }
]

const VIEWS = new Set<string>(DOCX_MARKUP_VIEWS)

// What Compare Documents takes of a revised version.
export const MAX_COMPARE_PARAGRAPHS = 500_000
export const MAX_COMPARE_TEXT = 16 * 1024 * 1024

// Whether `text` is what a compared paragraph may hold: no control characters but tab, line break and form feed,
// no lone surrogates or noncharacters.
export function comparableText(text: string): boolean {
	for (let k = 0; k < text.length; k++) {
		const code = text.charCodeAt(k)

		if (code >= 0xd800 && code <= 0xdbff && (text.charCodeAt(k + 1) & 0xfc00) === 0xdc00) k++
		else if (
			(code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0c) ||
			code === 0x7f ||
			(code >= 0xd800 && code <= 0xdfff) ||
			code === 0xfffe ||
			code === 0xffff
		)
			return false
	}

	return true
}

export const parseReviewCommand: DocxCommandParser<ReviewCommand> = (type, value) => {
	switch (type) {
		case "review.track": {
			if (field(value, "on") === undefined) return { type }

			const on = boolArg(value, "on")

			return on === undefined ? undefined : { type, on }
		}
		case "review.accept":
		case "review.reject": {
			const id = field(value, "id") === undefined ? null : idArg(value, "id")

			if (id === undefined) return undefined
			if (field(value, "next") === undefined) return id === null ? { type } : { type, id }

			const next = boolArg(value, "next")

			if (next === undefined) return undefined

			return id === null ? { type, next } : { type, id, next }
		}
		case "view.markup": {
			const mode = choiceArg<DocxMarkupView>(value, "mode", VIEWS)

			return mode === undefined ? undefined : { type, mode }
		}
		case "review.compare": {
			const paragraphs = comparedParagraphs(field(value, "paragraphs"))

			return paragraphs === undefined ? undefined : { type, paragraphs }
		}
		default:
			return { type }
	}
}

// A revised version's paragraphs: strings of comparable text within the limits.
function comparedParagraphs(value: unknown): readonly string[] | undefined {
	if (!Array.isArray(value) || value.length > MAX_COMPARE_PARAGRAPHS) return undefined

	let total = 0

	for (const paragraph of value as unknown[]) {
		if (typeof paragraph !== "string" || !comparableText(paragraph)) return undefined

		total += paragraph.length

		if (total > MAX_COMPARE_TEXT) return undefined
	}

	return value as string[]
}
