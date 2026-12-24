import type { PdfDomDocument } from "./types"

// The file each document was opened from, for the documents of one file opened again (usePdfDocument's reopen). Held
// weakly and as a token of its own, never as a link between two documents: a closed one stays free to go.
const files = new WeakMap<PdfDomDocument, object>()

export function markSameFile(document: PdfDomDocument, reopened: PdfDomDocument): void {
	const file = files.get(document) ?? {}

	files.set(document, file)
	files.set(reopened, file)
}

export function isSameFile(a: PdfDomDocument, b: PdfDomDocument): boolean {
	const file = files.get(a)

	return file !== undefined && file === files.get(b)
}
