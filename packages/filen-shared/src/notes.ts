import striptags from "striptags"
import { checklistParser } from "./checklistParser"
import { decodeHtmlEntities } from "./htmlEntities"
import { utf8Length } from "./utf8"

// The server takes a note's content as at most this many characters of ciphertext: a 27-character prefix, then
// the base64 of the JSON `{"content":"…"}` and its 16-byte tag.
const MAX_ENCRYPTED_NOTE_CONTENT_LENGTH = 2 * 1024 * 1024
const MAX_NOTE_CONTENT_JSON_BYTES = Math.floor((MAX_ENCRYPTED_NOTE_CONTENT_LENGTH - 27) / 4) * 3 - 16

// The most UTF-8 bytes a note's content can have; characters JSON escapes count for more.
export const MAX_NOTE_CONTENT_BYTES = MAX_NOTE_CONTENT_JSON_BYTES - '{"content":""}'.length

const PREVIEW_LENGTH = 128
const STRIP_CHUNK = 4096
const BLANK_PARAGRAPH = "<p><br></p>"
const BLOCK_END = /<\/(?:p|li|h[1-6]|div|blockquote|pre)>|<br\s*\/?>/gi
// Characters a strict reference can hold between its "&" and its closing ";".
const REFERENCE_BODY_END = /[^#0-9A-Za-z]/g

// Without a separator, stripping glues the text of adjacent blocks together.
function separateBlocks(html: string): string {
	return html.replace(BLOCK_END, "$& ")
}

// Rich notes are Quill HTML, whose text escapes `&`, `<` and `>`. Decoding after the tags are gone keeps
// an escaped "<Header>" as text instead of stripping it.
function appendStripped(text: string, stripped: string): string {
	return (text + decodeHtmlEntities(stripped)).replace(/\s+/g, " ").trimStart()
}

// A reference match starts at "&" and holds no other "&", so only one starting at the last "&" can straddle
// the cut, and only while everything after that "&" could still be its body.
function decodableLength(stripped: string): number {
	const amp = stripped.lastIndexOf("&")

	if (amp === -1) {
		return stripped.length
	}

	REFERENCE_BODY_END.lastIndex = amp + 1

	return REFERENCE_BODY_END.test(stripped) ? stripped.length : amp
}

// The text up to the first blank paragraph, or up to the first newline in a note that has none. A segment without
// text (an empty heading, an image) is passed over like a leading blank line.
// striptags' stream keeps its tag state across chunks, so the chunk outputs concatenate to the stripped text of
// everything read and only grow at the end: once the preview is full, later chunks only append past it.
function richPreview(content: string): string {
	const strip = striptags.init_streaming_mode()
	let separator = BLANK_PARAGRAPH
	let start = 0
	let searchFrom = 0
	let text = ""
	// Stripped text from an "&" on whose reference may continue in the next chunk.
	let pending = ""

	while (true) {
		let cut = content.indexOf(separator, searchFrom)

		// No blank paragraph is left, so none is searched for again.
		if (cut === -1 && separator === BLANK_PARAGRAPH) {
			separator = "\n"
			cut = content.indexOf(separator, searchFrom)
		}

		const end = cut === -1 ? content.length : cut

		while (start < end && text.length < PREVIEW_LENGTH) {
			let chunkEnd = Math.min(start + STRIP_CHUNK, end)

			// A chunk ends before its last "<", so no block end straddles two chunks.
			if (chunkEnd < end) {
				const lastTag = content.slice(start, chunkEnd).lastIndexOf("<")

				chunkEnd = lastTag > 0 ? start + lastTag : chunkEnd
			}

			pending += strip(separateBlocks(content.slice(start, chunkEnd)))
			start = chunkEnd

			const decodable = decodableLength(pending)

			text = appendStripped(text, pending.slice(0, decodable))
			pending = pending.slice(decodable)
		}

		if (text !== "" || pending !== "" || cut === -1) {
			return appendStripped(text, pending).slice(0, PREVIEW_LENGTH).trimEnd()
		}

		searchFrom = cut + separator.length
	}
}

// Plain text, Markdown and code are stored as typed: "<" and "&" are text. The first line that is not blank
// keeps its indentation.
function firstTextLine(content: string): string {
	const text = content.search(/\S/)

	if (text === -1) {
		return ""
	}

	const start = content.lastIndexOf("\n", text) + 1
	const end = content.indexOf("\n", text)

	return content.slice(start, end === -1 ? content.length : end)
}

// A slice keeps the string it was cut from alive, and previews outlive the note content in list caches.
function detachedPreview(text: string): string {
	return Array.from(text.slice(0, PREVIEW_LENGTH)).join("")
}

// Whether the server would refuse this content. A UTF-16 unit is 1 to 6 bytes of JSON, so its length alone
// decides for all but large content.
export function exceedsNoteContentLimit(content: string): boolean {
	if (content.length * 6 <= MAX_NOTE_CONTENT_BYTES) {
		return false
	}

	return content.length > MAX_NOTE_CONTENT_BYTES || utf8Length(JSON.stringify({ content })) > MAX_NOTE_CONTENT_JSON_BYTES
}

export function createNotePreviewFromContentText(type: "rich" | "checklist" | "other", content?: string): string {
	try {
		if (!content || content.length === 0) {
			return ""
		}

		if (type === "rich") {
			return richPreview(content)
		}

		if (type === "checklist") {
			return detachedPreview(checklistParser.firstNonEmptyContent(content))
		}

		return detachedPreview(firstTextLine(content))
	} catch {
		return ""
	}
}

// Note history newest first. `id` breaks a timestamp tie: history ids are server-assigned and increasing,
// so the higher id is the later edit. Bigint throughout; does not mutate the input.
export function sortNoteHistory<T extends { id: bigint; editedTimestamp: bigint }>(history: readonly T[]): T[] {
	return [...history].sort((a, b) => {
		if (a.editedTimestamp !== b.editedTimestamp) {
			return a.editedTimestamp > b.editedTimestamp ? -1 : 1
		}

		return a.id === b.id ? 0 : a.id > b.id ? -1 : 1
	})
}
