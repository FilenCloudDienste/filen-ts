// Typed refusals of the PDF writer: the caller decides what to show (and never gets a partial file).
export type PdfWriteErrorReason =
	// An image the writer cannot embed: unknown or damaged encoding, or the platform cannot decode it.
	| "imageUnsupported"
	// An image over the pixel budget for decoding.
	| "imageTooLarge"
	// Marked content, artifacts or saved graphics states left open at the end of a page or the document.
	| "unbalanced"
	// A password the standard security handler cannot take (SASLprep prohibits it, ISO 32000-2 §7.6.4.3.3).
	| "password"
	// Restricted permissions with a permissions (owner) password that is empty or equal to the open password: a reader
	// tries the given password, or none, as owner password first (Algorithm 12), so either lifts them.
	| "protection"
	// The platform lacks something the request needs (WebCrypto for encryption).
	| "unsupported"
	// Options a standard the request claims forbids (an encrypted PDF/A file).
	| "conformance"
	// A call out of order: drawing on a finished page, or after the document was finished.
	| "state"

export class PdfWriteError extends Error {
	readonly reason: PdfWriteErrorReason

	constructor(reason: PdfWriteErrorReason, message: string) {
		super(message)
		this.reason = reason
		this.name = "PdfWriteError"
	}
}
