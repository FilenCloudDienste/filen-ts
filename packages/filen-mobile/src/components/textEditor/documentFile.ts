/**
 * A text file as the editor opens and saves it. The editor holds LF lines and no byte order mark; the
 * file's encoding, mark and line ending are remembered at load and restored on save, so a save changes
 * only what was edited (a file mixing endings gets the one most of its lines use).
 *
 * No DOM or native imports, so it is testable in node.
 */

import {
	decodeTextBytes,
	detectLineEnding,
	editableAsIs,
	encodeTextBytes,
	lineBreak,
	looksLikeText,
	type EncodedText,
	type LineEnding
} from "@filen/shared/textEncoding"
import { isProbablyBinaryText } from "@/lib/previewType"
import { readAllBytes, readUtf8Text, type RangeReader } from "@/lib/rangeTransfer"

export type DocumentFormat = {
	/** WHATWG name of the encoding the file was read with. */
	encoding: string
	bom: boolean
	lineEnding: LineEnding
}

export type LoadedDocument = {
	text: string
	format: DocumentFormat
	/** False when a save could not write the untouched parts of the file back as they were. */
	editable: boolean
}

const BOM = "\ufeff"

export const DEFAULT_DOCUMENT_FORMAT: DocumentFormat = {
	encoding: "utf-8",
	bom: false,
	lineEnding: "lf"
}

/** The line breaks CodeMirror recognises, as its `doc.toString()` joins them. */
export function normalizeLineBreaks(text: string): string {
	return text.replace(/\r\n?/g, "\n")
}

/**
 * Reads and decodes a file. Null when cancelled, "notText" when its bytes are not text.
 *
 * Strict UTF-8 streams. Only a file that is not UTF-8 is read again as whole bytes, to find its encoding.
 */
export async function loadDocument(
	read: RangeReader,
	size: number,
	{ isCancelled, languageHint }: { isCancelled: () => boolean; languageHint: string | null }
): Promise<LoadedDocument | "notText" | null> {
	const utf8 = await readUtf8Text(read, size, {
		isCancelled
	})

	if (utf8 === null) {
		return null
	}

	if (utf8 !== "malformed") {
		return toLoadedDocument(utf8.text, "utf-8", utf8.bom, true)
	}

	const bytes = await readAllBytes(read, size, {
		isCancelled
	})

	if (bytes === null) {
		return null
	}

	// On the raw bytes: a legacy codepage decodes nearly any byte, so the decoded text no longer tells.
	if (!looksLikeText(bytes)) {
		return "notText"
	}

	const decoded = decodeTextBytes(bytes, {
		languageHint
	})

	return toLoadedDocument(decoded.text, decoded.encoding, decoded.bom, editableAsIs(decoded))
}

function toLoadedDocument(text: string, encoding: string, bom: boolean, editable: boolean): LoadedDocument | "notText" {
	if (isProbablyBinaryText(text)) {
		return "notText"
	}

	return {
		text: normalizeLineBreaks(text),
		format: {
			encoding,
			bom,
			lineEnding: detectLineEnding(text)
		},
		editable
	}
}

/** The bytes a save writes, or where the file's encoding has no byte for a character. */
export function encodeDocument(text: string, format: DocumentFormat): EncodedText {
	const lines = text.replace(/\r\n?|\n/g, lineBreak(format.lineEnding))

	return encodeTextBytes(format.bom ? BOM + lines : lines, format.encoding)
}
