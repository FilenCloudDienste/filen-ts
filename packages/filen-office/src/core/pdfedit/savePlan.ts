import { estimateSavePeak, fitsBudget, PDF_FRESH_HEAP, type PdfHeapUse, type PdfMemoryProfile } from "./budget"
import { signatureAllows, type PdfSignatureState, type PdfToolClass } from "./signaturePolicy"

// How a document is written, decided before anything is written. A signed document is saved incrementally (its
// signed byte ranges stay as they are) when every change made is one its signers allowed and a revision can be
// appended to its file. Everything else is a full rewrite with unused objects dropped: an incremental save of an
// unsigned document would keep deleted pages, annotations and text in the revision before it, readable by anyone with
// the file. Encryption is kept as it is. A save is refused when a rewrite would break signatures the user did not agree
// to break, when its memory estimate passes the engine's budget, or when the engine is poisoned.

export type PdfSaveMode = "incremental" | "full"

export type PdfSaveRefusal =
	// The engine hit a trap or ran out of memory: its document is not trustworthy.
	| "poisoned"
	// Writing needs more memory than this browser allows for a file this size.
	| "overBudget"
	// A rewrite would invalidate signatures; asked first.
	| "invalidatesSignatures"

export interface PdfSaveInput {
	// The open file's size.
	readonly inputBytes: number
	readonly signatures: PdfSignatureState
	// Kinds of change made since opening.
	readonly changes: readonly PdfToolClass[]
	// Whether a revision can be appended to the file; absent: it can.
	readonly canAppend?: boolean
	// The user agreed to invalidate the signatures (a save that breaks them).
	readonly invalidateConfirmed: boolean
	readonly poisoned: boolean
	readonly memory: PdfMemoryProfile
	// What the engine's heap holds as the save starts; absent: a fresh engine.
	readonly heap?: PdfHeapUse
}

export interface PdfSavePlan {
	readonly mode: PdfSaveMode
	// Encryption is never changed by a plain save.
	readonly encryption: "keep"
	// Signature fields the save invalidates (a rewrite of a signed document).
	readonly invalidates: readonly string[]
	// The heap the save is expected to reach.
	readonly peakBytes: number
	// MuPDF's write options, plain words: the save adds the encryption (kept, or the Protect dialog's) through
	// composeWriteOptions (security.ts).
	readonly options: string
	readonly refuse: PdfSaveRefusal | null
}

// Unused objects dropped, never renumbered: MuPDF writes the document in memory, so a compacting rewrite would change
// the object numbers of the live document under the page (its widget and annotation ids) and under the history (the
// logged steps a rebuild runs again). The numbers left free cost a few bytes in the cross-reference stream.
export const PDF_FULL_SAVE_OPTIONS = "garbage=yes,objstms,compress"
// No object streams: a reader that never learned them still reads the signed revisions, and the appended one stays
// plain to check.
export const PDF_INCREMENTAL_SAVE_OPTIONS = "incremental"

export function planSave(input: PdfSaveInput): PdfSavePlan {
	const signed = input.signatures.fields.length > 0
	const incremental = signed && input.canAppend !== false && input.changes.every(change => signatureAllows(input.signatures, change))
	const invalidates = signed && !incremental ? input.signatures.fields : []
	const peakBytes = estimateSavePeak(input.inputBytes, false, input.heap ?? PDF_FRESH_HEAP)
	const refuse: PdfSaveRefusal | null = input.poisoned
		? "poisoned"
		: !fitsBudget(peakBytes, input.memory)
			? "overBudget"
			: invalidates.length > 0 && !input.invalidateConfirmed
				? "invalidatesSignatures"
				: null

	return {
		mode: incremental ? "incremental" : "full",
		encryption: "keep",
		invalidates,
		peakBytes,
		options: incremental ? PDF_INCREMENTAL_SAVE_OPTIONS : PDF_FULL_SAVE_OPTIONS,
		refuse
	}
}
