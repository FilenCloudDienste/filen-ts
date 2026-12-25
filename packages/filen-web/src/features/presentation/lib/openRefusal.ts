import type { PresentationRefusal } from "@filen/office/core/presentation"
import type { PreviewKey } from "@/lib/i18n"

// The viewer's words for a deck that refused to open, by its typed reason.
const REFUSAL_KEYS: Partial<Record<PresentationRefusal, PreviewKey>> = {
	malformed: "previewPptxMalformed",
	tooLarge: "previewPptxTooLarge",
	tooDeep: "previewPptxTooLarge",
	rightsManaged: "previewPptxRightsManaged",
	unsupportedEncryption: "previewPptxUnsupportedEncryption",
	damagedEncryption: "previewPptxDamagedEncryption",
	// An encrypted package read without being unlocked first (the opener asks for a password it can open with).
	encrypted: "previewPptxEncrypted",
	unsupported: "previewPptxUnsupported",
	notImplemented: "previewPptxUnsupported"
}

// Refusals a second try can fix (the worker went away, the call was called off, a read failed).
export const RETRYABLE_REFUSALS: ReadonlySet<PresentationRefusal> = new Set(["failed", "aborted", "closed"])

// The words for a deck that refused to open: its reason's, else the generic failure.
export function openRefusalKey(reason: PresentationRefusal): PreviewKey {
	return REFUSAL_KEYS[reason] ?? "previewPptxLoadFailed"
}
