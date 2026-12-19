import { comparePdfText, type PdfCompareKind, type PdfCompareResult } from "@filen/office/core/pdfedit"
import type { PreviewKey } from "@/lib/i18n"
import type { PdfCompareFailure } from "@/features/pdf/compare/compareText"

// Compare's plain parts: the run (the earlier version's pages read first, as it is the one fetched, then the shown
// document's), and the words for its kinds and failures.

export interface PdfCompareProgress {
	readonly read: number
	readonly total: number
}

export interface PdfCompareReaders {
	// Pages of the document shown.
	readonly currentPages: number
	readonly readCurrent: (onPage: (read: number) => void) => Promise<string[]>
	readonly readEarlier: (onOpen: (pages: number) => void, onPage: (read: number) => void) => Promise<string[]>
}

export async function runPdfCompare(
	readers: PdfCompareReaders,
	onProgress: (progress: PdfCompareProgress) => void
): Promise<PdfCompareResult> {
	let earlierPages = 0
	let earlierRead = 0
	const report = (currentRead: number): void => {
		onProgress({ read: earlierRead + currentRead, total: earlierPages + readers.currentPages })
	}

	report(0)

	const earlier = await readers.readEarlier(
		pages => {
			earlierPages = pages
			report(0)
		},
		read => {
			earlierRead = read
			report(0)
		}
	)
	const current = await readers.readCurrent(report)

	return comparePdfText(earlier, current)
}

const KIND_KEYS: Readonly<Record<PdfCompareKind, PreviewKey>> = {
	added: "previewPdfCompareAdded",
	removed: "previewPdfCompareRemoved",
	changed: "previewPdfCompareChanged"
}

export function compareKindKey(kind: PdfCompareKind): PreviewKey {
	return KIND_KEYS[kind]
}

const FAILURE_KEYS: Readonly<Record<PdfCompareFailure, PreviewKey>> = {
	password: "previewPdfCompareFailedPassword",
	tooLarge: "previewPdfCompareFailedTooLarge",
	unreadable: "previewPdfCompareFailed"
}

export function compareFailureKey(failure: PdfCompareFailure): PreviewKey {
	return FAILURE_KEYS[failure]
}
