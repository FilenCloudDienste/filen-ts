import type { FileVersion } from "@filen/sdk-rs"
import { PDF_COMPARE_MAX_WORDS } from "@filen/office/core/pdfedit"
import { openPdf, pdfPageText, type PdfDocument, type PdfPasswordReason } from "@filen/office/dom/pdf"
import type { FileItem } from "@/features/drive/lib/actions"
import { PREVIEW_RANGE_CHUNK, PREVIEW_RANGE_MAX_READ } from "@/features/preview/hooks/usePreviewRangeSource"
import { openOriginRangeSource } from "@/features/preview/lib/origin/rangeSource"
import { PDFJS } from "@/features/preview/lib/pdfjsModule"
import { PDF_WORKER_SRC, pdfViewerSetup } from "@/features/preview/lib/pdfViewerSetup"
import { versionAsFile } from "@/features/videos/lib/library.logic"

// The page texts Compare diffs: the document shown (with its unsaved changes) and an earlier version of the file, read
// by range through the SDK into a pdf.js document of its own (only what the text needs is read, never held twice) and
// closed again once read.

export type PdfCompareFailure =
	// The earlier version needs a password the current one does not open it with.
	| "password"
	// More words than are compared.
	| "tooLarge"
	// Not read (not a PDF, a read that failed).
	| "unreadable"

export class PdfCompareError extends Error {
	readonly failure: PdfCompareFailure

	constructor(failure: PdfCompareFailure) {
		super(`compare: ${failure}`)
		this.failure = failure
	}
}

const WORD = /\S+/gu

// Page texts in order. `own`: the document is this reader's, so each page's parsed resources go once read (never on the
// viewer's document, whose pages are on screen). Rejects past PDF_COMPARE_MAX_WORDS words, and when `signal` aborts.
export async function readPageTexts(
	document: PdfDocument,
	own: boolean,
	signal: AbortSignal,
	onPage: (read: number) => void
): Promise<string[]> {
	const texts: string[] = []
	let words = 0

	for (let number = 1; number <= document.numPages; number++) {
		signal.throwIfAborted()

		const page = await document.getPage(number)
		const content = await page.getTextContent()

		if (own) page.cleanup()

		const text = pdfPageText(content.items).text

		words += text.match(WORD)?.length ?? 0

		if (words > PDF_COMPARE_MAX_WORDS) throw new PdfCompareError("tooLarge")

		texts.push(text)
		onPage(number)
	}

	signal.throwIfAborted()

	return texts
}

// The page texts of `version` of `file`. A password-protected version is opened with `password` (the one the current
// version was opened with), once; asked again, or without one, it is refused as "password".
export async function readVersionPageTexts(
	file: FileItem,
	version: FileVersion,
	password: string | undefined,
	signal: AbortSignal,
	onOpen: (pages: number) => void,
	onPage: (read: number) => void
): Promise<string[]> {
	signal.throwIfAborted()

	const source = await openOriginRangeSource({ kind: "file", file: versionAsFile(file.data, version) }, crypto.randomUUID(), {
		access: "authed"
	}).catch(() => {
		throw new PdfCompareError("unreadable")
	})
	const reads = new AbortController()
	let refuse: (reason: PdfPasswordReason) => void = () => undefined
	const refused = new Promise<never>((_, reject) => {
		refuse = () => {
			reject(new PdfCompareError("password"))
		}
	})
	let answered = false
	const opening = openPdf(
		PDFJS,
		{
			kind: "ranges",
			length: source.size,
			read: (offset, count) => source.reader.readRange(offset, offset + count, reads.signal),
			chunkSize: PREVIEW_RANGE_CHUNK,
			maxRead: PREVIEW_RANGE_MAX_READ
		},
		{
			...pdfViewerSetup().shared,
			worker: { kind: "script", src: PDF_WORKER_SRC },
			onPassword: reason => {
				if (answered || password === undefined || !opening.password(password)) refuse(reason)

				answered = true
			}
		}
	)
	const aborted = new Promise<never>((_, reject) => {
		signal.addEventListener(
			"abort",
			() => {
				reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"))
			},
			{ once: true }
		)
	})

	// A rejection nobody waits for once the race settled.
	refused.catch(() => undefined)
	aborted.catch(() => undefined)

	try {
		const document = await Promise.race([opening.promise, refused, aborted]).catch((error: unknown) => {
			throw error instanceof PdfCompareError || signal.aborted ? error : new PdfCompareError("unreadable")
		})

		onOpen(document.numPages)

		return await Promise.race([readPageTexts(document, true, signal, onPage), aborted]).catch((error: unknown) => {
			throw error instanceof PdfCompareError || signal.aborted ? error : new PdfCompareError("unreadable")
		})
	} finally {
		reads.abort()
		void opening.destroy()
		source.close()
	}
}
